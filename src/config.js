// Configuration comes from environment variables with safe defaults.
// Every value is documented in .env.example and README.md.

function int(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function num(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n)) return fallback;
  if (min !== undefined && n < min) return min;
  if (max !== undefined && n > max) return max;
  return n;
}

function str(name, fallback) {
  const raw = process.env[name];
  return raw === undefined || raw === '' ? fallback : raw;
}

function list(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function loadConfig() {
  return {
    port: int('PORT', 8080, 1, 65535),
    host: str('HOST', '0.0.0.0'),
    logLevel: str('LOG_LEVEL', 'info'),
    serverSecret: str('SERVER_SECRET', ''),
    tokenTtlSeconds: int('TOKEN_TTL_SECONDS', 21600, 60, 604800),

    tickHz: int('TICK_HZ', 40, 10, 60),
    snapshotHz: int('SNAPSHOT_HZ', 20, 5, 60),

    maxRooms: int('MAX_ROOMS', 200, 1, 10000),
    maxPlayersPerRoom: int('MAX_PLAYERS_PER_ROOM', 4, 2, 12),
    teamSize: int('TEAM_SIZE', 2, 1, 6),
    minPlayersPerTeam: int('MIN_PLAYERS_PER_TEAM', 1, 1, 6),
    roomIdleTtlMs: int('ROOM_IDLE_TTL_MS', 120000, 10000, 3600000),
    resumeGraceMs: int('RESUME_GRACE_MS', 90000, 5000, 600000),

    maxPayloadBytes: int('MAX_PAYLOAD_BYTES', 4096, 256, 65536),
    maxBufferedBytes: int('MAX_BUFFERED_BYTES', 262144, 16384, 4194304),
    inputRatePerSec: int('INPUT_RATE_PER_SEC', 60, 5, 240),
    inputBurst: int('INPUT_BURST', 90, 5, 480),
    maxConnectionsPerIp: int('MAX_CONNECTIONS_PER_IP', 12, 1, 500),
    maxJoinAttemptsPerMin: int('MAX_JOIN_ATTEMPTS_PER_MIN', 30, 1, 600),
    heartbeatMs: int('HEARTBEAT_MS', 10000, 1000, 60000),
    idleTimeoutMs: int('IDLE_TIMEOUT_MS', 30000, 5000, 300000),
    presencePerMin: int('PRESENCE_PER_MIN', 20, 1, 600),
    invitePerMin: int('INVITE_PER_MIN', 10, 1, 600),
    protocolErrorsBeforeClose: int('PROTOCOL_ERRORS_BEFORE_CLOSE', 10, 1, 100),

    allowedOrigins: list('ALLOWED_ORIGINS', ['*']),
    serveClient: str('SERVE_CLIENT', 'true') !== 'false',
  };
}
