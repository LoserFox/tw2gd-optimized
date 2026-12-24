# Native reporter procedures and near-complete corpus emission

## Compiler changes

- 自定义过程现在支持 Variant 返回值、隐式空字符串返回、显式 return、自定义 reporter 及布尔过程。
- 在表达式中遇到 reporter 调用时，将操作数按原始求值次序提升为临时值：前项的读取发生在后项过程的修改之前；逻辑短路保留，不会提前运行未选择的一侧。递归参数求值先于递归让出；函数停止/取消后不再提交调用者的赋值。会发生异步 reporter 的事件条件仍有独立验证边界。
- 对非 Warp 递归和可能让出的过程选择显式调度器，保留 Warp 变体的同步语义，并处理必须定期让出的计时 Warp 循环。
- 处理固定 TurboWarp 版本对于 null 变量 ID、缺少定义的游离 procedure prototype、空 IR 节点及明确过时 no-op 块的真实约定。旧 reporter 的 JS undefined 使用 Godot null 表达；JSON 轨迹里 undefined 与省略字段的区别尚未纳入通用验证契约。
- 原生音频音量、pitch、pan、清除效果、全局停止以及播放等待生命周期；Headless 用逻辑时钟和音调计算等待，真实音频通过 Godot AudioStreamPlayer 和原生 AudioEffectPanner。波形和设备时延仍不属于本轮通过的验证范围。

## 固定 114 份上游 SB3 审计

| 指标 | 上一轮 | 本轮 |
|---|---:|---:|
| 完整代码生成（含未运行） | 95/114 | 112/114 (98.25%) |
| 原生 opcode 曾出现在可生成工程中 | 94/148 | 108/148 |
| 原生积木出现次数落在可生成工程中 | 8277/9237 | 8876/9237 (96.09%) |
| 原版完整 SAY/plan/pass/fail/end 序列一致 | 26 | 44 |
| 这些用例累计 pass 断言 | 138 | 198 |

另 68 份可生成工程未进行原版运行差分。剩余两个未生成工程：
- `tw-forkphorus-515-wait-zero-seconds-in-warp-mode.sb3`：依赖 Music 扩展，当前范围明确不包含 Music。
- `tw-repeat-procedure-reporter-infinite-analyzer-loop.sb3`：源图缺少 block `bd`，图验证拒绝；没有丢掉坏边来伪造通过。

因此对于该固定语料中的 112 份在范围内、有完整图的项目，生成成功率为 112/112。但行为覆盖不是生成成功率；原生库存还包含 40 种未出现在本语料中的 opcode，44 个通过的工程仅代表执行了其断言所覆盖的行为。颜色/物体碰撞、渲染像素、音频输出、随机序列及完整输入交互轨迹仍有未完成的验证；真实复杂游戏不得据此宣称 1:1。

复现：

```sh
node scripts/upstream-case.js build/reporter-audit
node scripts/coverage.js build/reporter-audit/report.json
node scripts/upstream-case.js build/reporter-static --static-only
node --test --test-concurrency=1 test/reporters.test.js
```

新增上游真实用例覆盖 reporter Fibonacci/阶乘、非 Warp 递归及其让出、参数求值顺序、循环计数/条件的副作用、兼容层异步 Promise、变量自动创建、缺失定义、旧原生块及 Warp timer。另有合成 1 秒音频的 Godot 逻辑测试，验证其他脚本停止音频后 10 帧内释放等待但不终止调用脚本。
