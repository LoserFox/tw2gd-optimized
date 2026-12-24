# C# 热点后端与复杂项目回归

## 后端架构

默认维持可读 GDScript、Godot 资源和原生 Shader。新增 `--csharp-hotspots`，从**同一份固定版本 TurboWarp IR**静态选择计算密集的同步 Warp 过程，不重新解析 Scratch 逻辑。第一版只选择无副作用的标量数值循环，使用循环次数作为候选提示，而非声称所有候选都有性能收益。

- 过程读写的标量按变量 ID、角色及作用域绑定；允许读取角色坐标、方向。拒绝列表、动态字符串操作、外部输入、引擎写入、Pen、异步和过程嵌套等不满足当前内核边界的操作。
- C# 内核通过一次调用接收快照和实参，执行双精度数值循环，只在完全成功时返回写入集合。动态非数字、非有限数值、中间溢出和执行燃料不足都回退至原始 GDScript，不提交部分 C# 写入。
- 原始 GDScript 可读、可修改，所有不适合交给 C# 的过程保留。没有符合条件的过程就不生成 .NET 工程；`hotspots.json` 明确记录入选及排除理由。
- 有内核的项目生成 Godot 4.8 .NET 工程（Godot.NET.Sdk 4.8.0、net10.0）；普通输出不需要 .NET。编译和运行需要对应的 Godot .NET 及 .NET 10 SDK。
- [managed.js](../src/lab/managed.js) 实际编译 C#，用原版 TurboWarp 同时检查完整轨迹与独立过程闭包。只有两种后端都吻合且实际调用过 C# 内核，才输出通过验证的清洁混合工程。这不证明未执行路径等价，也尚未进行真实游戏运行时间引导的自动选择。

```sh
npm ci --ignore-scripts
node src/cli.js game.sb3 build/game --csharp-hotspots --ir
cd build/game
dotnet build
# 使用 Godot 4.8 .NET 编辑器打开/导入工程
```

复现实验（`GODOT` 指向 Mono 版，`DOTNET` 可指定 SDK 路径，离线可将 `TW2GD_NUGET_SOURCE` 指向 GodotSharp/Tools/nupkgs）：

```sh
node examples/make-hot-demo.js build-hot.sb3
node src/lab/managed.js build-hot.sb3 build/managed-validation
node scripts/benchmark-hotspots.js build/managed-benchmark
```

生成的数值内核样例：64 个全程观测点、21 个闭包用例与原版一致；20 次 C# 命中和 1 次字符串动态输入回退。实际 Godot 4.8 .NET/.NET 10.0.300 编译成功。1000 次调用每次 1000 次加法（含真正跨语言边界），两种实现均得到 12,000,000；实测优化后的 GDScript 中位数约 283.7 ms，C# 12.4 ms，约 22.8 倍。此结果是合成热点，不等于整款游戏 FPS。

## 复杂工程测试分层

### 上游固定版本测试

直接利用 TurboWarp 的依赖内置 `test/fixtures/execute` SB3，再加入 `load-extensions/confirm-load/pen-dolphin-3d.sb3`，不会另造参考测试。原版测试通过 SAY 传递 plan/pass/fail/end；转换后实际观测同一序列。仅执行十个经过筛选的原版算术、比较、列表及过程测试，其余进行静态转换审计。运行：

```sh
node scripts/upstream-case.js build/upstream-audit
```

实测 114 个原版 SB3：10 个通过全部 SAY 序列（累计 126 个 pass 断言，另含两份完整比较矩阵），28 个仅通过代码生成、未执行验证，75 个明确报告不支持的语义，1 个源图存在缺失引用而拒绝。典型复杂 case：

| 原版项目 | 主要阻塞 |
|---|---|
| tw-gh-249-quicksort.sb3（3 个过程） | Warp while 与过程内部 stop 语义 |
| pen-dolphin-3d.sb3（5 角色、19 个过程） | 广播与等待、舞台切换、跨角色读取、三角函数 |
| tw-zombie-cube-escape-284516654.sb3 | 广播及接收入口 |
| forkphorus-befunge-eratosthenes.sb3（15 个过程） | 字符串索引、跨角色变量、询问/回答、停止语义 |

本轮实际修复了比较与数值转换边界、空白字符语义、NaN/Infinity 的字符串表现、负数取模和高位浮点字面量精度；高位数字保留原二进制 IEEE-754 负载，防止 GDScript 解析时差一个 ULP。Scratch 编辑器内没有事件帽的游离原生积木记录为 unattached，不当作自动执行入口。

### Scratch 官网社区工程

```sh
python3 scripts/download-corpus.py build/community-input --community
node scripts/community-case.js build/community-input build/community-output
node scripts/audit-project.js INPUT.sb3
```

后者纯静态读取源 ZIP、资产哈希、积木统计、TW IR、候选 C# 内核、缺失语义，不执行脚本或扩展。社区资产不放入仓库。带固定项目 JSON 哈希的三份工程进行虚拟时钟下原版编译执行、状态与 Pen 命令前缀差分（数值变量和列表严格比较，坐标容差 2e-5）：

| 社区工程 | 验证结果 |
|---|---|
| [Fibonacci calc](https://scratch.mit.edu/projects/1446246353/) | 41/41 个状态点一致 |
| [fibonacci spiral](https://scratch.mit.edu/projects/1453184894/) | 41/41 个状态点、13/13 画笔命令一致 |
| [Fibonacci Sequence](https://scratch.mit.edu/projects/1446079301/) | 200,000 初始列表项，4/4 个状态点、6/6 画笔命令一致；大列表限制了当前日志长度 |
| [Scratch Performance Benchmark](https://scratch.mit.edu/projects/1446081290/) | 复杂计时、广播、字符串和监视器语义缺口 |
| [spaghetti clicker!!!!!!!!!!!](https://scratch.mit.edu/projects/1448136090/) | 广播、颜色碰撞、变量监视器等缺口 |
| [Mandelbrot Fractal Explorer](https://scratch.mit.edu/projects/435842045/) | 428 个积木、8 个过程；Warp while、文字查询、变量/列表监视器等缺口 |
| [Mandelbrot Set](https://scratch.mit.edu/projects/278529014/) | 1944 个积木、51 个过程；源文件存在悬空 block 引用，静态验证拒绝 |
| [Epic Pen Art (Rainbow Mandelbrot Set)](https://scratch.mit.edu/projects/302336756/) | 克隆、Warp while 及克隆入口缺口 |

以上是生成检查、有限行为轨迹及上游断言的不同验证等级，**不能将通过少量轨迹解释为完美迁移**。复杂游戏的下一关键组件是显式脚本调度器（事件排队、广播/等待、停止/重启、克隆及 Warp），之后才能把实际游戏行为完整对齐；GPU 像素和声音输出也尚未完成等价验证。
