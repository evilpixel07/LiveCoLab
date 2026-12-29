// Loaded into the server under test with `--import`: reports its use of the computer every second.
import { monitorEventLoopDelay } from "node:perf_hooks";

const delay = monitorEventLoopDelay({ resolution: 10 });
delay.enable();
let before = process.cpuUsage();
let at = performance.now();
setInterval(() => {
  const used = process.cpuUsage(before);
  const now = performance.now();
  process.send?.({
    cpuPercent: ((used.user + used.system) / 1000 / (now - at)) * 100,
    rssMb: process.memoryUsage.rss() / 1024 / 1024,
    loopDelayMs: delay.percentile(99) / 1e6,
  });
  before = process.cpuUsage();
  at = now;
  delay.reset();
}, 1000).unref();
