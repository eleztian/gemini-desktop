#!/usr/bin/env node
// 异步任务 runner：由插件用 detached 方式拉起，跑完把结果写成状态文件。
import { runDesktopTask } from "../lib/desktop.mjs"
import { webRun } from "../lib/web.mjs"
import { writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { taskFile } from "../lib/desktop.mjs"

const opts = JSON.parse(process.argv[2])
const id = opts.id

function save(obj) {
  const p = taskFile(id)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(obj, null, 1))
}

try {
  const r = opts.mode === "web"
    ? await (async () => {
        const t0 = Date.now()
        const w = await webRun({ prompt: opts.prompt, cwd: opts.cwd, model: opts.model, timeoutSec: opts.timeoutSec, log: () => {} })
        return { ...w, seconds: (Date.now() - t0) / 1000 }
      })()
    : await runDesktopTask({ ...opts, id })
  save({ id, state: "done", finishedAt: Date.now(), ...r })
} catch (e) {
  save({ id, state: "error", finishedAt: Date.now(), error: String(e && e.message || e) })
}
