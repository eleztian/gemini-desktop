独立新任务：忽略本对话此前所有历史消息，只处理下面这一件。

【执行约定】无人值守：不要向用户提问或等确认；不确定时不要凭感觉选：从第一性原理出发，结合真实场景、实际数据和当前现状（读代码/配置/日志，必要时取证）做出最正确的决定，并把疑问、选择、依据、被排除的方案写进结果文件。

请对 gemini-desktop 这个 magpie 插件仓库（Go 仓库无关，这是 JS + Swift）做 code review。只读，不要修改任何文件。

仓库路径：/Users/tian/Documents/deepseek-harness/default-workspace/gemini-desktop

重点看最近 3 个提交的改动（git diff HEAD~3..HEAD）：
1. core/ax_helper.swift 的 ensure-window（Castor 风格恢复窗口）和 window-health
2. lib/events.mjs 的事件日志 / 告警 / watchdog
3. lib/desktop.mjs 的 runDesktopTask 埋点、autoRestart、maybeProactiveRestart

按严重程度列出问题，给出 文件:行号 和修改建议。特别关注：并发/锁/异常路径、ensure-window 的边界、autoRestart 会不会误重启、事件日志写入是否会影响主流程。

-----
【结果文件约定】
做完之后，把结论本身（Markdown 正文，不要只写 "done" 这类占位）写进：
/Users/tian/Documents/deepseek-harness/default-workspace/gemini-desktop/.gemini-task/gt-my56xk18-eh5at/result.md
用你的文件工具直接写这个文件。聊天里只回一句 done 就行，不用重复正文。