# Native interaction and data coverage

本轮在显式原生调度器上继续补齐真实工程中出现的语义：

- 变量/列表监视器：导入原始变量监视器的可见状态和位置，原生 show/hide 实现，提供可观察的 monitor ID、当前值与可见性，以及 Godot 原生显示层。初版不保证 Scratch 监视器皮肤、滚动布局或滑块交互一致；非变量的监视器仍未迁移。
- 原生 ask/answer：共享回答、顺序问题队列、输入框、脚本挂起/恢复、取消待处理问题。显式 `--answer=VALUE` 仅用于测试输入，不在普通运行中自动回答。
- `cast.toInteger` 使用 JavaScript ToInt32 的截断和 2^32 环绕（含 NaN、Infinity），不是 Godot 默认有符号 64 位整数转换。
- 计数器、当地日期和 Unix 时间起算的 days since 2000；原生坐标/目标滑行（逻辑 30 Hz），原生音量设置及读取，think 与有时限的气泡。视觉气泡和监视器 UI 是原生初版，音量逻辑测试不等于音频波形对照。
- 大型未审查社区项目只做 Godot 启动检查，不为 boot-only 情况输出整份状态和巨量 Pen 指令，避免把日志缓冲区溢出误判为游戏启动失败。

## 实测

固定 114 个上游工程，最新语义审计：95/114 (83.33%) 可生成，69 个只生成未验证、26 个完整断言流一致（138 个 pass 断言），18 个明确不支持，1 个源引用不完整。相较调度器初版 85/114，新增 10 个可生成工程。固定原生清单中 94/148 个 opcode 出现在可生成工程，50/148 出现在断言流一致工程；9237 个原生积木出现次数中有 8277 (89.61%) 位于可生成工程。这些都是 corpus presence/工程统计，**并非 89.61% 已验证行为覆盖率**。

27 项回归（包含原有 GDS、C# 实测、调度器与两个新增交互测试）通过。新增分帧滑行与音量测试另外实际运行并通过：在虚拟时间下比对原版 VM 的每个坐标帧和报告值。问答对照原版 SAY 流，同时验证监视器在前后两帧的值及可见状态。ToInt32 比较 JS 原生位转换和实际 Godot 输出。

```sh
node --test --test-concurrency=1 test/native-interaction.test.js
node scripts/upstream-case.js build/interactions-audit
node scripts/coverage.js build/interactions-audit/report.json
node scripts/community-case.js build/community-input build/interactions-community
```

社区 8 个工程：三份 Fibonacci 仍保持原有前缀差分一致；Scratch Performance Benchmark、Mandelbrot Fractal Explorer 和 Epic Pen Art 可在 Godot 导入并启动，但尚未进行完整原版输入/输出差分；spaghetti clicker 仍缺颜色碰撞与停止全部声音等；另一个源工程有悬空 block 引用。严格区分 boot 与 match。

下一阶段优先：过程返回及 reporter procedure、原生颜色/物体碰撞、音频停止/特效、完整输入与随机数回放，以及标准积木分支覆盖。GPU 像素验证和真实项目整局行为验证未完成。

自定义 reporter、原生音频和新的覆盖率审计见 [原生过程报告器](native-reporters.md)。
