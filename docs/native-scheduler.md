# 原生调度与覆盖率审计

目标：原生语义及真实项目的可观察行为达到 99% 覆盖，而不是只让转换器接受 99% 的积木。与 C# 热点后端共用固定版本 TurboWarp IR。

## 已实现

- 对需要并发的项目生成显式调度器（`scheduler.gd`），不依赖 Godot 的信号订阅次序来模拟 Scratch 线程次序。每个脚本实例具有稳定入口标识、线程状态、等待目标、停止/重启标记。
- 实现广播、广播并等待、克隆创建/删除（局部变量和列表复制、图层归属、300 个克隆的限制）、自定义命令内部的 stop、停止其他脚本、Stop All、重启同一广播脚本、舞台切换和计时边缘触发。
- Warp 同步循环保留不让出语义；超出显式工作限制时报错，不能当作等价通过。保留简单工程的原有执行与闭包回放路径，尚未将并发轨迹纳入闭包优化契约。
- 补充三角函数、对数与幂、UTF-16 长度和字符索引、列表内容与插入、跨角色属性查询、距离和相对图层操作。单独 UTF-16 代理项不能在 Godot 字符串中无损表达时显式失败。
- Stop All 的细微差异：TurboWarp 会替换线程数组，但当前扫过的旧数组仍可能继续执行并启动新线程。调度器保留这个行为，而不是直接取消整组脚本。对应上游回归固定在测试中。

## 复现

```sh
npm ci --ignore-scripts
node --test --test-concurrency=1 test/scheduler.test.js
node scripts/upstream-case.js build/upstream-scheduler
node scripts/coverage.js build/upstream-scheduler/report.json > coverage.json
node scripts/community-case.js build/community-input build/community-scheduler
```

对并发断言，参考原版 VM 使用实际 `runtime._step()`（包括新产生的线程与边缘帽），虚拟时钟为 30 Hz。对原有简单用例保留既有让出边界测试方式。对比完整 SAY/plan/pass/fail/end 序列，不仅检查 exit code。

首轮 114 份 TurboWarp 上游工程审计：85/114（74.56%）可完整生成代码，旧实现为 38/114（33.33%）。59 个仅生成、25 个完整断言流一致；另外 1 个 Stop All 顺序反例随后修复，并在独立原版对照测试中通过（总计 26 个、138 个 pass 断言）；28 个仍有明确不支持的语义，1 个源 JSON 引用缺失。完整复跑可能因环境及限时而改变结果，以生成 JSON 为准。

覆盖率报告独立列出固定 VM 原生 primitive/hat 清单（含 TurboWarp 原生扩展以及旧版隐藏块，排除没有 primitive 的菜单）、在 fixture 中出现的原生 opcode、可生成工程、通过完整断言流工程及出现频次。当前首轮 108/148 原生 opcode 曾出现在测试集；85/148 曾出现在可生成工程；50/148 曾出现在通过断言工程。出现并不意味着执行，断言通过并不意味着像素、声学或所有路径一致。

社区用例：既有 3 个 Fibonacci 工程的 41、41、4 帧前缀仍吻合，Pen 命令 0、13、6 项一致；Epic Pen Art (Rainbow Mandelbrot Set) 由不支持变为实际 Godot 导入、运行成功（尚无原版前缀对照）。另外三个案例仍缺监视器、32 位索引转换、询问与回答、颜色碰撞等；另一个源文件有悬空 block。

下一阶段：监视器、询问/回答、滑行、声音、碰撞与像素，补齐不在当前 fixture 中的标准积木；建立以输入/状态/副作用为单位的并发全轨迹对照，以及虚拟随机数和输入事件。不能将 74.56% 生成率或 26 个断言流解释为 99% 行为覆盖。

原生监视器、询问/回答、滑行与索引转换的后续审计见 [原生交互覆盖](native-interaction.md)。
