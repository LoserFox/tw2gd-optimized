# 原生视觉、Pen 与真实工程验证

仍然坚持通过 TurboWarp IR 转译。直接映射原生 IR 节点；对上游没有原生 IR 的少数 operation，仅显式匹配 TW 的 `compat` 节点（如移动到鼠标、播放声音），不会运行未翻译的 JS，也不回退到 SB3 积木树翻译器。

## 当前实现

- [effects.gdshader](../runtime/effects.gdshader)：color、fisheye、whirl、pixelate、mosaic、brightness、ghost。独立角色的 shader 参数保留 Scratch 原始数值，按原版 [效果参数映射](https://github.com/scratchfoundation/scratch-render/blob/develop/src/ShaderManager.js) 与 [变换顺序](https://github.com/scratchfoundation/scratch-render/blob/develop/src/shaders/sprite.frag) 执行；仅在角色使用效果时分配材质。
- [pen_canvas.gd](../runtime/pen_canvas.gd)：舞台和角色之间的持久化 480×360 SubViewport，按帧提交新笔迹和图章，然后丢弃已绘制命令。不在脚本里逐像素着色，也不每帧遍历全部历史线段。角色分别持有落笔、颜色、饱和度、亮度、透明度和直径；移动两个坐标时只画一条线。支持 Scratch 2 hue/shade 的旧版语义；stamp 冻结当时造型、变换、材质。
- 原生键盘入口、精灵点击入口、前后图层、随机数、指定目标/鼠标的移动与朝向、边缘反弹、按名称播放声音及等待。
- [audio.js](../src/audio.js)：将旧版 Scratch 的单声道 IMA ADPCM WAV 转为 PCM，避免 Godot 无法导入。Crab 原始音频的 103,680 个有效 PCM 样本与 FFmpeg 解码结果一致（按 WAV fact 长度裁剪）。

目前不是渲染等价证明：描边边缘采样、Shader 像素与 GPU 累积混合尚需真实图形设备对照；点击和反弹使用变换后的造型矩形而非 Scratch 像素轮廓，不能替代精确碰撞。音频 headless 测试以逻辑时钟模拟播放时长，不验证听感。键盘脚本重入、完整停止语义、广播、克隆及随机/输入事件记录尚未完成。现有 lab 的 trace-1 契约继续拒绝视觉、音频和外部输入节点，不把状态日志冒充完整语义验证。

## 真实工程（Scratch Team）

2026-12-23，固定版本 TurboWarp VM、Node.js 24、Godot 4.8 headless。每个可编译工程启动 40 个 physics tick（含初始观察共 41 个状态）。项目可从官方 [Starter Projects](https://scratch.mit.edu/help/starter_projects/) 获得，资产不提交到本仓库。

| 真实项目 | 生成/启动 | 对照结果 |
|---|---|---|
| [Paint with Gobo](https://scratch.mit.edu/projects/10015857/) | 通过 | 42 条画笔/清除命令，未比较实际画布像素 |
| [Spiral Maker](https://scratch.mit.edu/projects/11641125/) | 通过 | 固定中心鼠标、随机输入 0.25；201/201 条 TW Pen point/line/clear 命令一致，坐标容差 2e-5 |
| [Wizard Spells](https://scratch.mit.edu/projects/11829803/) | 通过 | Dragon 的 1、2、3、Space 四次键盘事件，原版和生成工程的全部七种效果状态一致 |
| [Animate the Crab](https://scratch.mit.edu/projects/10015059/) | 通过 | 原生造型、运动、旧格式音频导入及 headless 执行；未比较音频渲染 |
| [Pong Starter](https://scratch.mit.edu/projects/10128515/) | 明确拒绝 | 缺失 sensing.touching、sensing.touchingColor、control.stopAll，未生成缺逻辑的工程 |

Spiral 的随机输入仅在测试工程临时替换，与原版参考执行使用同一输入；真实转换不固定随机数。参考录制执行固定项目 JSON 哈希，只用本地内置 Pen 和记录命令的 renderer stub，不执行任何第三方扩展。Wizard 对照只针对 Dragon 的效果脚本，不把 Fairy 的音频路径纳入效果测试。

复现：

```sh
npm ci --ignore-scripts
python3 scripts/download-corpus.py build/corpus-input
node scripts/corpus.js build/corpus-input build/corpus-output
npm test
```

输出 report.json 包含源哈希、状态与首次分歧；下载磁盘上的原版项目仅用于测试。上游项目若变化，独立参考测试会拒绝执行，需人工检查新的项目 JSON 再更新固定哈希。

## 为什么 GDScript，何时不用它

GDScript 是面向人类编辑的第一个后端，并非性能上限。Godot 的 [CPU 优化指南](https://docs.godotengine.org/en/latest/tutorials/performance/cpu_optimization.html) 区分脚本计算和引擎原生调用。渲染、音频和纹理操作应交给引擎或 Shader；热点纯计算不必由 GDScript 承担。

同一台 CPU 上执行 100 万次浮点递推，先预热再运行 5 次：Godot 4.8 GDScript 中位数约 22.44 ms，Node.js 24 的 V8 JavaScript 中位数约 1.69 ms（约 13.3 倍）。这是**微基准，不是整款 Scratch 游戏的 FPS，更不是 TurboWarp 整体性能比**。可运行：

```sh
godot --headless --script scripts/bench-arithmetic.gd
node scripts/bench-arithmetic.js
```

推荐后端路线：保留可读的 GDScript 作为默认输出；把 IR 上已验证的热点计算和大批量状态更新抽成可替换的过程，由 C# 或 C++/GDExtension 后端接管，并用相同闭包用例做差分验证和实际游戏基准。Shader、Pen 画布已经走原生渲染路径；不要将每个简单积木都跨语言调用。未来的自动搜索应该同时比较可读性、动态类型转换次数和实测运行时间，而不是仅比较脚本字节数。
