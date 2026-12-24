# tw2gd

将 Scratch 3 的 `.sb3` 工程通过 **TurboWarp IR** 编译成可编辑的 Godot 4 场景和 GDScript。当前为原生积木子集的实验实现。生成后的工程可以脱离 Node.js 和 Scratch VM 运行。

[设计愿景、模块职责和分阶段验收标准](docs/architecture.md) · [优化路线图：语义提升与 PGO v2](docs/optimization-roadmap.md) · [自动调优实验](#自动调优实验)

## 快速运行

开发环境使用 Node.js 24、npm 11 和 Godot 4.8。需要访问 npm 和 GitHub 的源码归档。请使用可信的本地 SB3。

```sh
npm ci --ignore-scripts
npm run demo -- --ir
godot --headless --path build/demo --import
godot --path build/demo
```

也可以直接在 Godot 编辑器导入 `build/demo/project.godot`。箭头应从左边出发，向右移动 20 次，最后上移 40 步。修改 `actor_arrow.gd` 里的 `proc_advance` 即可改变每步行为。

```sh
node src/cli.js my-project.sb3 build/my-project --ir
# 可选：只把符合静态约束的数值热点编译成 C#
node src/cli.js my-project.sb3 build/my-hybrid --csharp-hotspots
# 可选：把大而稀疏的 PNG 造型改成分块页表，降低显存占用
node src/cli.js my-project.sb3 build/my-sparse --sparse-textures
# 可选：只打包 PNG 造型的 alpha 包围盒（默认阈值 2，可写 --trim-textures=ALPHA）
node src/cli.js my-project.sb3 build/my-trim --trim-textures
```

输出目录必须是新目录，防止覆盖手工修改。每个角色对应一个 Sprite2D 和一份脚本。舞台为第一个子节点，舞台变量由其他角色通过 `stage` 引用。造型放在 `art/` 下。

- `--ir` 额外写入 `tw-ir.json`，包含脚本、过程变体、类型位掩码、积木 ID 和诊断信息。该文件会包含源项目数据。
- `--baseline` 关闭常量循环次数简化和数值参数特化，便于与优化版本做对照。
- 未支持的脚本会产生非零退出码。各入口独立尝试生成 IR。存在诊断时，只有指定 `--ir` 才会写出诊断文件，不生成缺少逻辑的可运行工程。

## 从 SB3 到场景

1. [前端](src/frontend.js) 使用固定版本的 [TurboWarp scratch-vm](https://github.com/TurboWarp/scratch-vm/tree/1b700bf6530aa26466cf584ccba8069133bc53ab/src/compiler) 反序列化工程，逐入口执行 `IRGenerator.generate()`。自定义积木随调用依赖收集。保留优化前的结构化 IR、调用变体和让出标记。未引用的过程暂不导出。不会执行项目扩展或生成 JS 作为中间代码。
2. [分析](src/analysis.js) 汇总同一过程变体的所有调用点。只有所有实参类型均落在 TurboWarp 的数值集合时，才使用 `float` 形参并消去相应的数值转换。
3. [后端](src/backend.js) 只根据 IR 生成脚本体。原始角色、造型及事件元数据用于工程装配。变量依 ID 和作用域绑定，名称冲突自动加后缀。
4. [运行时](runtime/) 使用 480×360 舞台及 30 Hz 逻辑时钟，处理坐标、旋转中心、基础类型转换和列表索引。普通循环保留 `await clock.tick`，不让出的 Warp 过程保持同步。

示例工程的自定义积木会生成以下代码。

```gdscript
func proc_advance(arg_distance: float) -> void:
    scratch_x += arg_distance
    stage.v_score = (number(stage.v_score) + 1.0)
```

## 覆盖范围

| 部分 | 当前实现 |
| --- | --- |
| 入口和控制 | 绿旗、键盘与精灵点击入口（矩形命中）、条件、重复、普通 while、等待、部分停止语义、可达的自定义过程 |
| 数据和运算 | 局部与全局变量、列表增删改查、基础算术、比较、逻辑、部分字符串运算、Scratch 取整、随机数 |
| 运动和外观 | 坐标、步进、方向、矩形反弹、显示隐藏、大小、造型切换、简单文字、七种 Shader 图形效果、SVG 和位图造型 |
| 侦测 | 基础键鼠状态和逻辑计时器 |
| Pen 与音频 | 持久化 GPU 画布、线与图章、颜色和直径、旧版 Hue/Shade、PCM/单声道 IMA ADPCM 音频 |
| 暂缓 | 音乐、视频侦测及第三方扩展 |
| 尚未覆盖 | 广播、克隆、精确像素碰撞、部分事件和原生积木、完整调度与递归语义 |

目前每次可让出的循环迭代对应一个逻辑时钟信号。TurboWarp 可能在一次屏幕刷新前执行多轮脚本，多个脚本的执行顺序、计时、屏幕边界限制、特殊数字、Unicode、列表特殊索引和造型渲染仍可能存在差异。云变量只保留本地值。转换成功并不保证行为完全一致。

## C# 热点及复杂项目

[实测 C# 热点后端、TurboWarp 上游 114 个测试工程和社区项目覆盖](docs/managed-and-complex-corpus.md)。

## 原生视觉及真实工程验证

见 [原生实现在五个官方项目上的实测结果](docs/native-visuals.md)，包括 Pen、Shader 以及 GDScript/V8 的 CPU 小基准。现有自动调优契约仍限制在同步确定性子集。

## 差分测试

```sh
npm test
# Godot 不在 PATH 时可设置 GODOT 环境变量
godot --headless --path build/demo --fixed-fps 30 --quit-after 21 -- --trace
```

[测试](test/compiler.test.js) 运行 TurboWarp 编译后的单线程样例，每次调用 `sequencer.stepThread` 直到下一次让出或结束。随后分别导入并运行基线和优化后的 Godot 工程，逐步比较两个角色的 x、y、变量和列表，报告首个分歧。测试还涵盖负半数取整、混合参数类型、循环引用和不支持的 Pen 节点。只对受控样例运行原始程序。

## 自动调优实验

```sh
npm run lab -- examples/demo.sb3 build/lab
# 复用上一轮参考记录，无需重新运行原始 Scratch 脚本
npm run lab -- examples/demo.sb3 build/replay build/lab/trace.json
```

该命令会执行可信项目，要求输出目录尚不存在。普通转换无需运行 lab。当前实验范围为单绿旗、能结束的脚本和同步自定义积木，具体支持范围见[验证契约](src/lab/contract.js)。

| 产物 | 用途 |
| --- | --- |
| `trace.json` | 原版 TurboWarp 的过程实参、进出状态、每次让出与结束记录 |
| `closures.json` | 各过程变体的传递读写集合、调用关系、独立用例与原始轨迹索引 |
| `closure-counterexample-*.json` | 全程一致但独立过程不一致时的首个反例 |
| `report.json` | 数值形参特化与常量循环简化的四种组合、验证结果和选中配置 |
| `counterexample-*.json` | 仅在不一致时写出，保存首个不同事件的期望值和实际值 |
| `project/` | 基线通过后生成的无过程探针工程，可直接用 Godot 打开 |

每个候选先通过完整轨迹，再逐个验证原始过程调用：从 TW IR 静态提取可能读写的角色坐标、变量和列表，合并被调用过程的依赖；从调用前轨迹恢复这些字段（其余字段恢复项目初始值），不执行绿旗脚本，直接调用转换后的 GDScript 过程。嵌套调用的边界和结果也逐事件比较。随机列表索引、可能为随机的动态索引及其他未建模副作用暂时拒绝。方向在此契约中不可修改，从项目初始状态取得。该机制不是对所有输入的形式化证明，也不独立提取可部署函数；探针及回放入口不会进入普通工程。

当前只对通过完整轨迹和独立用例的候选比较角色脚本大小，未测量性能。参数搜索范围与后续计划见[架构说明](docs/architecture.md)。
