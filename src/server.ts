import 'dotenv/config';
import { prepareOllama } from './providers/llm/ollamaCheck';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { ROOT, assertProviderKeys, loadConfig, type AppConfig } from './config';
import { createProviders, type Providers } from './providers/registry';
import { createStore } from './store';
import { createTimeTool } from './tools/timeTool';
import { MemoryBank } from './memory/memoryBank';
import { ToolExecutor } from './tools/executor';
import { CapacityError, SessionManager } from './session/sessionManager';
import type { SessionStore, Transport } from './types';
import { createLogger, type Logger } from './util/log';

export interface AppOverrides {
  config?: AppConfig;
  providers?: Providers;
  store?: SessionStore;
  log?: Logger;
  tools?: ToolExecutor;
  /** null = keep memory in RAM only (tests). */
  memoryPath?: string | null;
}

export function createApp(over: AppOverrides = {}) {
  const config = over.config ?? loadConfig();
  const log = over.log ?? createLogger(config.logLevel);
  // Missing keys do not crash the server: the page opens and shows what to put in .env.
  let setupError: string | null = null;
  if (!over.providers) {
    try {
      assertProviderKeys(config);
    } catch (err) {
      setupError = err instanceof Error ? err.message : String(err);
    }
  }
  // A local Ollama model needs the Ollama app running and the model downloaded; check (and warm it up) at start.
  const usesOllama = !over.providers && !setupError && config.llm === 'ollama';
  if (usesOllama) {
    void prepareOllama(config.models.ollamaBaseUrl, config.models.ollama).then((problem) =>
      problem ? log.warn(`LOCAL MODEL NOT READY: ${problem}`) : log.info(`local model ${config.models.ollama} loaded and ready`),
    );
  }
  const providers = over.providers ?? (setupError ? createProviders({ ...config, stt: 'mock', llm: 'mock', tts: 'mock' }) : createProviders(config));
  const store = over.store ?? createStore(config);

  const tools = over.tools ?? new ToolExecutor([createTimeTool(config.timezone)], config.toolTimeoutMs);
  // Long-term memory shared by all calls, saved to data/memory.json (tests pass memoryPath: null).
  const memory = new MemoryBank({
    llm: providers.llm,
    file: over.memoryPath === undefined ? config.memoryPath : over.memoryPath,
    timeoutMs: config.memoryTimeoutMs,
    log,
  });
  const manager = new SessionManager(
    config,
    store,
    () => ({ config, stt: providers.stt, llm: providers.llm, tts: providers.tts, tools, store, memory, log }),
    log,
  );

  const app = express();
  app.use(express.json());
  // The React client (client/dist) is served when it has been built; otherwise the plain fallback page in web/.
  const clientDist = path.join(ROOT, 'client', 'dist');
  const staticDir = fs.existsSync(path.join(clientDist, 'index.html')) ? clientDist : path.join(ROOT, 'web');
  app.use(express.static(staticDir));

  // What the assistant remembers (summary, keywords, facts), and a way to wipe it.
  app.get('/memory', async (_req, res) => {
    await memory.ready();
    res.json({ ...memory.get(), status: memory.status() });
  });
  app.delete('/memory', async (_req, res) => {
    res.json(await memory.clear());
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, active_sessions: manager.activeCount() });
  });

  // Lets the page show which providers are live (and warn in mock mode).
  app.get('/config', async (_req, res) => {
    const llmProblem = usesOllama ? await prepareOllama(config.models.ollamaBaseUrl, config.models.ollama, false) : null;
    res.json({
      // The configured provider names (e.g. "ollama"); tests that inject adapters see the adapter names.
      providers: over.providers
        ? { stt: providers.stt.name, llm: providers.llm.name, tts: providers.tts.name }
        : { stt: config.stt, llm: config.llm, tts: config.tts },
      mock: !setupError && [providers.stt.name, providers.llm.name, providers.tts.name].includes('mock'),
      sample_rate: 16000,
      vad_silence_ms: config.vad.silenceMs,
      setup_required: setupError !== null || llmProblem !== null,
      setup_message: setupError ?? llmProblem,
    });
  });

  app.post('/sessions', async (_req, res) => {
    if (setupError) return res.status(503).json({ error: 'setup_required', message: setupError });
    if (usesOllama) {
      const problem = await prepareOllama(config.models.ollamaBaseUrl, config.models.ollama, false);
      if (problem) return res.status(503).json({ error: 'setup_required', message: problem });
    }
    try {
      const s = manager.create();
      res.status(201).json({ session_id: s.id });
    } catch (err) {
      if (err instanceof CapacityError) return res.status(503).json({ error: 'busy', message: err.message });
      log.error('create session failed', err);
      res.status(500).json({ error: 'internal' });
    }
  });

  app.get('/sessions/:id', async (req, res) => {
    try {
      const rec = await manager.getRecord(req.params.id);
      if (!rec) return res.status(404).json({ error: 'not_found' });
      res.json({ ...rec, transcript: rec.turns });
    } catch (err) {
      log.error('get session failed', err);
      res.status(500).json({ error: 'internal' });
    }
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws/voice') {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, url.searchParams.get('session_id')));
  });

  function onConnection(ws: WebSocket, sessionId: string | null): void {
    const session = sessionId ? manager.get(sessionId) : undefined;
    if (!session || session.state !== 'IDLE') {
      ws.close(4404, 'unknown or already connected session');
      return;
    }

    const transport: Transport = {
      sendJson: (msg) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
      },
      sendAudio: (turnSeq, pcm) => {
        if (ws.readyState !== ws.OPEN) return;
        const header = Buffer.alloc(4);
        header.writeUInt32BE(turnSeq, 0);
        ws.send(Buffer.concat([header, pcm]), { binary: true });
      },
      close: () => {
        try {
          ws.close(1000, 'call ended');
        } catch {
          /* ignore */
        }
      },
    };

    // Detect half-open connections: no pong for a full interval -> terminate -> session ends as ws_closed.
    let alive = true;
    ws.on('pong', () => (alive = true));
    const heartbeat = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 10_000);
    heartbeat.unref();

    session.attach(transport);

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        session.onAudio(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      try {
        session.onClientEvent(JSON.parse(data.toString()));
      } catch {
        transport.sendJson({ type: 'error', code: 'bad_message', message: 'Invalid JSON event' });
      }
    });
    ws.on('close', () => {
      clearInterval(heartbeat);
      session.onSocketClosed();
    });
    ws.on('error', (err) => log.warn('ws error', err));
  }

  return {
    app,
    server,
    manager,
    store,
    config,
    setupError,
    memory,
    listen(port = config.port): Promise<number> {
      return new Promise((resolve) => {
        server.listen(port, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        for (const c of wss.clients) c.terminate();
        server.close(() => resolve());
      });
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const { listen, config, setupError } = createApp();
    const log = createLogger(config.logLevel);
    listen().then((port) => {
      log.info(`Voice-Bot on http://localhost:${port}`);
      log.info(`providers: stt=${config.stt} llm=${config.llm} tts=${config.tts}  store=${config.mongoUri ? 'mongodb' : 'files'}`);
      if (setupError) {
        log.warn(`SETUP NEEDED - the page will open but calls are disabled.\n${setupError}`);
      } else if ([config.stt, config.llm, config.tts].includes('mock')) {
        log.warn('MOCK providers active: captions are scripted and audio is silent. It does not hear you. Set real providers in .env (see SETUP.md).');
      }
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
