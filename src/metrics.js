// Counters and gauges exposed at /metrics as JSON and as Prometheus text.

export class Metrics {
  constructor() {
    this.startedAt = Date.now();
    this.counters = {
      ws_opened: 0,
      ws_closed: 0,
      hello_ok: 0,
      hello_fail: 0,
      rooms_created: 0,
      rooms_closed: 0,
      joins: 0,
      joins_rejected: 0,
      resumptions: 0,
      resumptions_failed: 0,
      matches_started: 0,
      matches_finished: 0,
      points: 0,
      inputs: 0,
      snapshots_sent: 0,
      snapshots_dropped: 0,
      protocol_errors: 0,
      rate_limited: 0,
      auth_failures: 0,
      malformed_json: 0,
      http_requests: 0,
      tick_lag_events: 0,
    };
    this.gauges = {
      rooms: 0,
      players: 0,
      connected: 0,
      matches: 0,
    };
    this.timings = {
      lastTickMs: 0,
      maxTickMs: 0,
      tickHzTarget: 0,
      rttMsP50: 0,
    };
  }

  inc(name, by = 1) {
    if (this.counters[name] === undefined) this.counters[name] = 0;
    this.counters[name] += by;
  }

  set(name, value) {
    this.gauges[name] = value;
  }

  observeTick(ms) {
    this.timings.lastTickMs = Math.round(ms * 100) / 100;
    if (ms > this.timings.maxTickMs) this.timings.maxTickMs = Math.round(ms * 100) / 100;
  }

  snapshot() {
    return {
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      counters: this.counters,
      gauges: this.gauges,
      timings: this.timings,
      memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    };
  }

  prometheus() {
    const lines = [];
    const put = (name, type, value, help) => {
      lines.push(`# HELP ${name} ${help}`);
      lines.push(`# TYPE ${name} ${type}`);
      lines.push(`${name} ${value}`);
    };
    put('volley_uptime_seconds', 'gauge', Math.round((Date.now() - this.startedAt) / 1000), 'Process uptime');
    for (const [k, v] of Object.entries(this.counters)) put(`volley_${k}_total`, 'counter', v, `Counter ${k}`);
    for (const [k, v] of Object.entries(this.gauges)) put(`volley_${k}`, 'gauge', v, `Gauge ${k}`);
    put('volley_tick_last_ms', 'gauge', this.timings.lastTickMs, 'Duration of the last simulation tick');
    put('volley_tick_max_ms', 'gauge', this.timings.maxTickMs, 'Worst tick duration since boot');
    put('volley_memory_rss_mb', 'gauge', Math.round(process.memoryUsage().rss / 1048576), 'Resident memory');
    return lines.join('\n') + '\n';
  }
}
