// Structured JSON-lines logger. One object per line, so any log drain can parse it.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger({ logLevel = 'info', service = 'volley-mp' } = {}) {
  const min = LEVELS[logLevel] ?? LEVELS.info;

  function emit(level, event, fields) {
    if (LEVELS[level] < min) return;
    const line = {
      ts: new Date().toISOString(),
      level,
      service,
      event,
      ...fields,
    };
    const text = JSON.stringify(line);
    if (level === 'error' || level === 'warn') process.stderr.write(text + '\n');
    else process.stdout.write(text + '\n');
  }

  const log = {
    debug: (event, fields = {}) => emit('debug', event, fields),
    info: (event, fields = {}) => emit('info', event, fields),
    warn: (event, fields = {}) => emit('warn', event, fields),
    error: (event, fields = {}) => emit('error', event, fields),
    child(base) {
      return {
        debug: (e, f = {}) => emit('debug', e, { ...base, ...f }),
        info: (e, f = {}) => emit('info', e, { ...base, ...f }),
        warn: (e, f = {}) => emit('warn', e, { ...base, ...f }),
        error: (e, f = {}) => emit('error', e, { ...base, ...f }),
      };
    },
  };
  return log;
}
