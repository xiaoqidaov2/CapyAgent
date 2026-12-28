# 识别引擎（真实 OCR / 模板 / 颜色）

设备层识别端口 `Recognizer`（`src/contracts/recognition.ts`）的真实实现。范围、契约边界与错误语义以此文为准；接口本身不改。

## 组件

| 文件 | 职责 |
|---|---|
| `src/device/windows/maa-recognition-mapping.ts` | 纯映射：请求 → `post_recognition` 参数；`RecoDetail` → 契约结果；像素 ↔ 0–1 归一化 |
| `src/device/windows/maa-tasker-recognizer.ts` | `Recognizer` 实现：`Tasker.post_recognition` 两段式、能力检查、显式错误 |
| `src/device/windows/maa-recognition-runtime.ts` | `createMaaRecognitionRuntime`：懒加载原生模块、建 Resource/Tasker、加载 OCR 模型、注册模板 |

旧的 `MaaRecognizer`（注入 `maa.Context` 调 `run_recognition_direct`）已删除：`Context` 只出现在 Tasker 回调里，生产路径拿不到，属于无法构造的死代码。

## 两段式识别

`post_recognition` 返回的是 **TaskId**，而 `recognition_detail` 接收 **RecoId**，不能直接查询。真实路径：

1. `tasker.post_recognition(recoType, recoParam, image)` → 等 `job.wait()`；
2. `tasker.task_detail(job.id).nodes[0]` 取 NodeId；
3. `tasker.node_detail(nodeId).reco` 取 `RecoDetail`；
4. `mapMaaResult` 把 `hit / score / count / text / box` 映射成契约结果，像素 box 除以截图宽高变回 0–1。

Tasker 不绑定 Controller 也能 `inited`，`post_recognition` 使用调用方传入的 PNG/JPEG 编码字节；本层不截图、不注入输入。`ImageData = ArrayBuffer`，绑定层用 `MaaImageBufferSetEncoded`，所以直接传 PNG 字节。

OCR 的文本断言（`contains` / `equals` / `regex`）仍由 `core/verify/assertions.ts` 判定：识别层返回区域内全部候选，不把断言语义压给引擎。

## OCR 模型

PP-OCR v3 中文模型（det.onnx / rec.onnx / keys.txt），来自 `MaaXYZ/MaaCommonAssets`：

```bash
node scripts/dev/fetch-ocr-models.mjs
```

默认目录 `resources/maa/ocr`；`resources/maa/*` 已被 `.gitignore` 排除，ONNX 不进 git。`--dest <dir>` 或环境变量 `LINGYI_OCR_MODELS` 可改目标：

```bash
node scripts/dev/fetch-ocr-models.mjs --dest D:\models\ppocr
set LINGYI_OCR_MODELS=D:\models\ppocr
```

脚本先写 `<file>.part`，完整后改名；已存在的文件默认跳过，`--force` 重下。`fetch` 自动解压 gzip 时不用压缩后的 `content-length` 校验解压后大小。

模型缺失或加载失败不影响模板/颜色识别，但任何 OCR 请求都会抛 `DEVICE_RECOGNITION_MODEL_MISSING`，不会返回 `hit: false` 冒充“画面上没有”。

## 模板

模板放在 `<dataRoot>/templates/<templateId>.png` 或 `<cwd>/resources/templates/<templateId>.png`。文件名去掉 `.png` 就是 `templateId`，启动时逐个 `Resource.override_image(templateId, pngBytes)` 注册；模板识别与特征识别共用这套名字。

- 用 `capyagent template add|crop|list|remove` 管理数据根模板：`add` 校验 PNG 与尺寸（8×8–512×512），同 id 同内容幂等、不同内容拒绝（`SKILL_VERSION_CONFLICT`）；`crop` 从整帧 PNG 按 `x,y,w,h` 像素裁一块并重编码，只依赖 `node:zlib`。
- 目录不存在 = 没有模板；模板请求带未知 id 会抛 `DEVICE_RECOGNITION_TEMPLATE_MISSING` / `template_not_registered`，错误文本列出已注册的 id。
- PNG 读取失败或 `override_image` 失败会中止工厂，抛 `DEVICE_RECOGNITION_TEMPLATE_MISSING` / `template_load_failed`。
- 子目录不递归；只收 `.png`（大小写不敏感）。

`resources/templates` 是随仓库提交的默认资产目录；数据根模板优先加载（见下节目录解析）。

## 错误语义

新增错误码已登记在 `src/contracts/errors.ts` 与 TRD §3.14：

| 错误码 | detail | 触发条件 |
|---|---|---|
| `DEVICE_RECOGNITION_MODEL_MISSING` | `ocr_model_missing` | OCR 模型三件套不全 |
| | `ocr_model_load_failed` | `post_ocr_model` 抛错或 job 非 3000（Succeeded） |
| `DEVICE_RECOGNITION_TEMPLATE_MISSING` | `template_not_registered` | 请求的 `templateId` 未注册 |
| | `template_load_failed` | 模板目录读取、PNG 读取或 `override_image` 失败 |
| `DEVICE_RECOGNITION_FAILED` | `job_failed` | `post_recognition` 投递抛错、`wait()` 抛错或 job 非 Succeeded（3000） |
| | `task_detail_missing` | 任务结束但取不到 node 列表 |
| | `node_detail_missing` | 取不到该 node 的 `RecoDetail` |

`hit: false` 只由真实识别结果产生，表示“引擎跑完了，画面没有命中”。能力缺失一律抛错。

## 真实验证

先构建，再抓一张含已知文字的窗口截图：

```bash
npm run build
node scripts/dev/fetch-ocr-models.mjs
node scripts/dev/recognize-probe.mjs --title "LINGYI OCR PROBE" --save-shot .tmp-ocr/window.png --text LINGYI2026 --color "#2078C8" --tolerance 4
```

`--title` 按标题子串找窗口；也支持 `--hwnd 0x...` 或 `--foreground`（Windows `GetForegroundWindow`）。截图方式默认 `framepool`，可 `--capture printwindow`。没有 `--image` 时才加载 `@maaxyz/maa-node` 抓图；有 `--image` 时只跑识别。

用同一张截图裁一块作模板（PowerShell / System.Drawing）：

```powershell
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile("$PWD\.tmp-ocr\window.png")
$crop = New-Object System.Drawing.Bitmap 640,100
$g = [System.Drawing.Graphics]::FromImage($crop)
$g.DrawImage($src, (New-Object System.Drawing.Rectangle 0,0,640,100),
  (New-Object System.Drawing.Rectangle 105,290,640,100), [System.Drawing.GraphicsUnit]::Pixel)
$crop.Save("$PWD\.tmp-ocr\window-crop.png", [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $crop.Dispose(); $src.Dispose()
```

再跑模板 + OCR + 颜色：

```bash
node scripts/dev/recognize-probe.mjs --image .tmp-ocr/window.png \
  --template .tmp-ocr/window-crop.png --template-id window-crop \
  --text LINGYI2026 --color "#2078C8" --tolerance 4
```

2026-12-09 的实测输出（Windows 10.0.26300，MaaFramework 5.14.2，2100×720 窗口）：

```json
"ocr": { "hit": true, "text": "LINGYI2026", "score": 0.922863, "textMatched": true },
"template": { "hit": true, "score": 1, "box": { "x": 0.05, "y": 0.4027777777777778, "width": 0.3047619047619048, "height": 0.1388888888888889 } },
"color": { "hit": true, "score": 0.9837023809523809 },
"errors": []
```

OCR 文本与窗口设置一致；同一张截图裁出的模板 TemplateMatch 分数为 1.0；颜色匹配覆盖 98.37% 的窗口面积（纯色背景）。

## 接线（组合根与 CLI）

`src/cli/composition.ts` 是唯一装配识别引擎的地方：

- `RecognizerChoice = 'none' | 'maa'`；`createCliPorts` 缺省 `maa`，只有测试或显式 `--recognizer none` 才用 `NoRecognition`。`none` 不会加载原生模块。
- `createRecognizer(choice)` 通过运行时工厂构造：模板根优先显式 `templatesDir`，其次 `<dataRoot>/templates`（目录存在时），最后 `<cwd>/resources/templates`；OCR 模型目录优先 `LINGYI_OCR_MODELS`，否则 `<cwd>/resources/maa/ocr`；两者都解析成绝对路径。测试用 `runtimeFactory` 注入假运行时，不加载 `@maaxyz/maa-node`。
- CLI 真实运行默认 `--recognizer maa`。OCR 模型缺失或加载失败时，运行开始前抛 `DEVICE_RECOGNITION_MODEL_MISSING`（detail 为 `ocr_model_missing` 或 `ocr_model_load_failed`），不会静默退回 `none`，也不会先启动游戏。
- `--dry-run` 打印识别就绪状态：`choice`、`templatesDir`、已注册模板、`ocrModelDir`、`ocr`（`ready` 或 `MISSING — <原因>`）与可选值 `maa, none`。预检只报告，不因模型缺失而失败。
- 识别运行时随 `CliPorts.close()` 释放（先 `device.dispose()`，finally 里 `dispose()` 识别运行时）；CLI 在运行的 `finally` 里调用 `close()`，原生 Tasker/Resource 不跨运行泄漏。

GUI 的真实执行器与 CLI 共用 `createCliPorts`；它当前显式传自己的识别选择，归 GUI 接线任务维护。

`createMaaRecognitionRuntime()` 返回 `{ recognizer, templateIds, templatesDir, ocrModelDir, ocrReady, ocrUnavailableDetail, ocrUnavailableMessage, dispose }`。`dispose()` 幂等，先 `Tasker.destroy()` 再 `Resource.destroy()`。

`templatesDir` / `ocrModelDir` 缺省相对 `process.cwd()`；CLI 会优先使用 `<dataRoot>/templates`（存在时），打包后的应用应显式传入安装目录或用户数据目录下的绝对路径。
