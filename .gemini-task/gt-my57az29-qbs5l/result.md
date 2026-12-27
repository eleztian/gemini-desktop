`lib/events.mjs:140-147` 的 `recordOutcome` 对 `alerts.json` 做无锁的读-改-写并用 `writeFileSync` 非原子覆盖，多进程并发任务同时结束时会导致连续失败计数丢失或读到截断 JSON 而将 `streak` 静默归零。
