# 全领域智能助手

全领域智能助手，主从模式 + 领域专家直聊：主助手分析需求、拆单派单，9 个一级大类专家专员各自干活（未内置领域自动组建动态专项专员，绝不因领域不在目录而拒绝或卡死），主助手验收汇总交付；也可从左侧面板「领域专家」入口任选专家直接多轮对话、发布任务。

![全领域智能助手界面](docs/screenshot.png)

助手不拒绝任何任务：软件不按任务类型、领域、格式做前置拦截，能不能执行由模型判断并尽力完成。底线（写在主助手与子助手预设中）：不写恶意代码、不提供可执行的恶意程序或攻击脚本、不自动发起攻击；授权范围内的安全审计、漏洞检测与防御修复可正常处理，但不自动执行攻击行为。

独立端：纯 Node 后端（自带运行时）+ 浏览器前端 + Electron 桌面壳，端口 8790，不依赖宿主。

## 启动

- 桌面版：双击 `desktop\全领域智能助手.exe`（启动页加载完自动开窗，关闭窗口会弹窗确认，确认后退出后端）。
- 网页版：`.\start.ps1`（自动读取/生成本次启动令牌并以 `?token=...` 打开浏览器）；也可 `.\runtime\node\node.exe server.mjs` 后手动访问 `http://127.0.0.1:8790/?token=<data\.session-token 内容>`。每次启动生成随机会话令牌写入 `data\.session-token`（仅当前用户可读）；除 `GET /api/health` 与凭 `x-shutdown-token` 关闭服务的 `POST /api/shutdown` 外，所有 `/api/*` 都要 Bearer 令牌、`ty_session` Cookie 或 `?token=`，带 `Origin` 的请求必须精确等于当前端口的 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`，`POST/PUT/PATCH` 必须 `Content-Type: application/json`。`/api/health` 只返回启动探测所需的最小字段（不泄露绝对路径和模型地址），界面再经鉴权的 `/api/status` 获取工作区、领域等状态。桌面版与网页版共用同一个数据目录 `data\`（默认 `D:\全领域智能助手\data`，可用 `TY_DATA_DIR` 覆盖；桌面旧 `userData\data` 仅作首次迁移源），`startMain` 用 `data\.server.lock` 做单实例锁，已有同数据目录实例时不再启动第二个后端，避免双服务并行跑定时任务。

首次启动自动在 `data\config.json` 生成默认配置，工作区默认 `文档\全领域智能助手工作区`（`%USERPROFILE%\Documents\全领域智能助手工作区`），并在其下自动创建 `记录\`（会话归档 md）与 `输出\`（子领域交付文件）。如果配置的工作区路径失效（例如盘符不存在的移动盘），服务会自动回退到默认工作区并照常启动，界面会提示原路径失效，可在「设置 → 工作区路径」重新选择；设置里填写不可创建的路径会被拒绝并提示原因。

使用前到「设置 → 模型」配置提供商、模型与 API 密钥（密钥用 Windows DPAPI 加密存 `data\secrets.dat`，内存同步到进程环境变量；不落 `config.json`，也不写系统环境变量；旧版写在 HKCU 环境变量里的密钥启动时自动迁入并清理）。

## 附件上传

- 输入区「＋ 附件」、粘贴、拖入均可上传**任意文件格式**（Word / Excel / PPT / PDF / 图片 / 压缩包 / 音视频 / 代码 / 无扩展名等），软件不按格式或扩展名过滤拒绝，格式能不能解析由模型决定；一次最多 8 个，单个不超过 20MB。
- 原文件按字节原样保存到 `工作区\附件\<会话id>\`，会话只存附件元数据；发给模型时只内联白名单格式：光栅图片（png/jpeg/gif/webp，≤8MB，需文件名与文件头双验证）与当前轮 PDF（≤2MB）走各协议原生图片/文档部件，纯文本解码后直接进文本；其余格式（docx/xlsx/pptx/zip、svg/html/非光栅图等）不直塞模型接口，只在提示文字里给出文件名、MIME、大小与绝对路径，由模型用 `read_file` / `run_powershell` 读取。已处理附件在工具循环内复用缓存，不重复读盘编码；历史轮次的 PDF 不重复内联。
- 附件下载接口只对通过文件头校验的光栅图片使用安全的图片 MIME 与 inline，其余一律 `application/octet-stream` + attachment 下载，并统一返回 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`，防止把上传的 HTML/SVG 当网页执行；前端非图片附件使用 `download` 下载。
- 待发区和历史消息都会显示图片缩略图或文件卡片（扩展名、文件名、大小）；历史附件可通过 `GET /api/sessions/<会话id>/attachments/<文件名>` 打开或下载；旧版 `images` 参数继续兼容。

## 主从模式

- 复杂任务自动拆单派发：涉及多步骤、跨领域、写改新文件、数据分析、方案策划、代码实现等普通复杂任务时，主助手自动拆解并直接派单给对应领域子专家并行执行（`approvedExecution=true`），无需用户先回复「开始」；只有不可逆或高风险操作（彻底删除/覆盖已有资料、改程序或系统配置、控制电脑、对外发布/交易）才先确认；简单问答小改直接处理。

```
用户 → 主助手（分析、拆单、答疑、汇总）
        ├─ dispatch_task → 子领域专员（独立上下文 + 领域技能 + 领域专属工具，通用工具含文件、终端、电脑操控、联网、tool_manager）
        │                    └─ 交付文件写入 工作区\输出\，回执返回主助手
        └─ 汇总各子任务回执 → 最终答复 → 会话与记录落盘
```

- 主助手工具（自适应按需展开 schema，详见「自适应工具加载」）：常驻 `dispatch_task`（派单：领域 / 标题 / 任务说明 / `approvedExecution` 显式布尔授权）、`ask_user_question`（缺关键信息时提问）、`read_file`、`list_files`、`write_file`、`run_powershell`、`web_search`、`web_fetch`、`load_tools`（按需加载工具 schema）；设置中配置了知识库时另有常驻 `knowledge_search`；其余工具（`delete_file`、`computer`、`tool_manager`、`finish_automation` 及全助手共享的 Office 与日历 10 工具：`office_word_create` / `office_word_read` / `office_word_replace` / `office_excel_create` / `office_excel_read` / `office_ppt_create` / `office_ppt_read` / `office_app_check` / `office_convert` / `calendar_ics_create`）按任务预匹配或直接通过 `load_tools` 加载后进入 `tools` 列表，运行时全部照常可执行。派单未传或传 `approvedExecution=false` 时，子助手工具层直接拒绝 `write_file`/`delete_file`/`run_powershell`/`computer`/`tool_manager` 及写文件类专属/Office 工具，只返回计划，回执状态为「未执行（待确认）」且 `ok=false`，主循环识别后向用户确认，不再把计划当完成；`approvedExecution=true` 才允许动手。普通复杂任务主助手默认自动传 `approvedExecution=true` 直接派单执行，不等用户回复「开始」；`approvedExecution=false` 仅用于用户明确只要计划或需要确认的高风险操作。
- 内置 PowerShell 7.7.1 终端工具：`run_powershell` 在随包 `runtime\pwsh\pwsh.exe`（PowerShell 7.7.1）执行命令或脚本段，返回退出码、成功标记、工作目录、用时与实际输出；主助手与各子助手都可用。每次调用独立进程（`cd` 不跨调用保留），`cwd` 相对工作区，默认仅工作区内（越界弹窗申请提权）；默认超时 60 秒、最大 300 秒；输出超过 12000 字符时返回首尾保留+中段报错行摘要，并把完整未截断原文流式全量写入 `.tmp` 临时日志（在结果末尾给出相对路径，本轮内可用 `read_file` 按行段或 `Select-String` 读取，本轮结束自动清理；未超限时不生成日志文件）；普通会话长脚本可先用 `write_file` 写成 `.ps1` 再执行；自动化任务硬底线禁止直接执行脚本文件（含无扩展名或任意扩展名，以及 node/python 带脚本参数）、禁止 `node -e` / `python -c` 内联解释器代码、点源脚本与 `& $变量` 动态执行，改用内联 PowerShell 命令逐段完成。
- 电脑操控工具：`computer` 是助手执行用的操作工具（不是界面终端面板），由随包 PowerShell 7.7.1（`-STA`）驱动，主助手与各子助手都可用。动作：`screen_info`（屏幕与光标位置）、`screenshot`（截屏，PNG 未指定路径时存本轮临时目录、结束自动清除，同时把 JPEG 预览图回传给模型看屏幕）、`record`（录屏，`durationSec` 1～15 默认 3、`fps` 1～5 默认 2，生成 GIF；未指定 `path` 时存本轮临时目录并自动清除，要保留请传 `path`，同时把按时间顺序抽样的多帧关键画面（最多 4 帧，附时间点）以 JPEG 回传给模型观察过程）、`move` / `click` / `drag` / `scroll`（屏幕物理像素）、`type`（支持中文与换行）、`key`（单键或 `Ctrl+A` 等组合，空格分隔依次按）、`clipboard_get` / `clipboard_set`、`windows`（列出可见窗口）、`window`（激活 / 关闭 / 最小化 / 最大化 / 还原 / 移动，按标题片段或句柄）、`app`（启动程序、打开网址或文件）、`wait`。截图保存路径与 `app` 的 `cwd` 默认仅限工作区内（越界弹窗申请提权）；每次控制电脑的动作（截屏、读取屏幕、鼠标键盘、剪贴板、窗口、启动程序、录屏、等待）执行前都会弹窗请求用户确认，用户可选「拒绝」「允许本轮」「本会话允许控制电脑」，允许本轮只对当前助手（主助手或发起该子任务）本轮后续电脑操作免重复提示、不扩散给并行子助手，本会话允许仅放行电脑控制、不会把文件权限改成全部权限，全部权限模式下控制电脑仍会提示，定时任务无人值守时直接拒绝；自动化任务下 `type`/`key` 键鼠输入被禁用，`app` 禁止解释器和脚本宿主；工具返回的图片仅保留最近两张随对话回传，兼容 OpenAI / Anthropic / Gemini 协议。
- 子领域：9 个一级大类专家各是一个独立子助手（`office` 通用办公、`tech` 工程与技术、`science` 自然科学与数学、`health` 生命健康与农业、`social` 社会科学、`humanities` 人文与艺术、`frontier` 交叉与前沿、`public` 社会与公共事务、`culture` 文化与生活方式），各有独立上下文、独立预设 `builtin\domains\<id>\preset.md` 与**各自领域的专属技能** `builtin\domains\<id>\SKILL.md`（`domain.json` 的 `skillName` / `skillDesc` 定义技能名与说明，`subFields` 列出二级领域名）；`preset.md` 只保留四段领域内容（职责范围、工作方法、质量标准、回报要求），公共执行与交付规则由 `runtime/prompt.mjs` 的 `SUB_SHARED_RULES` 单一来源注入，子助手启动时把预设 + 共享规则 + 该领域专属技能 + 专属工具完整清单合并为固定 system prompt，下方自适应工具目录通过 `excludeNames` 排除已完整列出的领域工具避免重复罗列（office 的 `SKILL.md` 也只保留一份统一「工具与环境探测口径」与一份「文档与 PDF 硬口径」，内置 Office/图表/海报工具直接出成品、不要求先探测 python-docx），只注入当前大类，不共用 persona 模板；默认只能访问工作区内，越界与主助手共用同一提权弹窗；回执含子任务编号、领域、模型、状态、用时、步数、交付文件、完整记录路径与结论。子任务结束前必须先在最后一条回复中给出正文交付结果；若模型只返回推理或空内容，运行时会提醒补正文，连续两次仍无正文则判任务未完成，不会把空正文当成完成。
- 子助手模型：设置 →「子助手模型」可为 9 个一级大类专家分别指定提供商与模型；不设置就跟随主模型。配置存 `data\config.json` 的 `subModels`（`{ "<一级大类id>": { "provider": "<提供商key>", "model": "<模型id>" } }`），提供商删除后对应子助手自动回落到主模型。派单回执与 `data\subtasks\` 记录实际所用模型。
- 并行上限与防卡死：每个会话最多同时运行 8 个子领域子任务，同一领域多个子任务同样并行执行，不再按领域串行排队；超出 8 个才等待空槽，等待期间收到停止信号立即清理 waiter 退出（含监听器挂载前已 abort 的竞态兜底），不残留悬空 waiter；子任务异常、报错、用户停止或提前退出都在 `finally` 中释放槽位，不会泄漏卡死后续任务。
- 派单记录落盘 `data\subtasks\<会话id>\<子任务id>.json`；领域名支持一级大类 id、中文名、二级领域名（`subFields`）、别名与模糊片段解析，旧领域名/旧 id（如 `govdoc`、`公文写作`、`design`、`finance`、`legal`、`code`、`engineering` 等）经 `LEGACY_DOMAIN_MAP` 自动归口到对应一级大类；遇到 9 个内置大类之外的领域名（如「汽车维修」「短视频剪辑」「咖啡烘焙」），`dispatch_task` 通过 `createDynamicDomain` 自动生成为该领域定制的「<领域名>专项专员」动态子助手（独立领域预设 + 通用工具与共享 Office 工具 + 完整安全与回执规则，按名称哈希生成稳定 `custom-xxxxxxxx` id 做并发槽与串行隔离，不污染内置 9 大类列表和设置页）；`domain` 留空时按任务标题（或 `task` 为空时用 `title`）兜底自动建动态专员，不再硬报「派单失败」空转。
- 主从工作循环步骤不设上限，持续做到真正完成或按规则停下，不按轮次或步数硬停、也不提前收尾；连续 60 步没有新交付或关键进展时，运行时只向模型注入一条检查汇报提醒，不停止任务；同一失败（同一工具、同一错误类型/错误文本，即使换了参数或数字；权限不足、写入被拒绝等软失败也计入）连续 3 次仍未通过时，主助手立即停止任务，向用户说明卡点、最近错误和尝试次数并询问下一步；子助手同样在 3 次后停止子任务并上报主助手，主助手收到子助手 needsUser/失败卡点回报时停止当前任务、汇报进度并询问用户，不原样重派；定时任务自动执行时不能弹窗提问也不会弹权限申请，需要信息时按合理假设继续并在结果中说明；自动化任务执行时不受同一失败 3 次停止、纯文本结束与子助手待确认停止约束，改为持续换方法推进：完成后调用 finish_automation 或连续多轮无动作才结束；模型接口 429/5xx/超时/断流自动重试（普通会话与定时任务有界退避，自动化任务持续重试），上下文超限强制压缩后继续，401/403 等不可自愈错误终止并告警；用户点「停止」随时终止。上下文接近阈值会自动压缩并继续任务（主助手与子助手共用 `compactMessageList` 同一实现、阈值配置与切点规则，子助手各自保留独立摘要与 `contextSummary` / `compactCount` 落盘），长任务可连续运行。嵌套工具事件在界面里以「【领域名】工具名」展示，用量并入会话统计。模型性能用量有两层展示（设置 →「工作步骤与用量」里的「显示模型性能用量」开关默认开启）：每条回答下方显示本轮性能条（输入/输出/缓存读取/缓存命中率/轮次/步数/用时/首字延迟/生成速度）；输入框卡片正上方常驻一行「本会话累计」暗金用量条（总用量 = 输入+输出、输入、输出、缓存读取、缓存命中率、轮次、步数、模型调用次数、累计用时，悬停可见非缓存输入与缓存写入量），统计口径合并了子助手派单的 token 消耗并随历史会话落盘恢复，模型下拉菜单底部也附精简版累计摘要。

- 网络搜索工具：`web_search` 联网搜索网页（默认必应，结果为空或失败自动回落百度），返回标题、链接、摘要与**安全识别标签**（木马/钓鱼、广告、虚假消息），`limit` 1～10 默认 6（Bing 额外附带最多 2～3 条单独标注 `【广告】` 的推广位以便识别过滤），不需要额外 API 密钥；`web_fetch` 打开 http/https 网页提取标题与纯文本正文（自动去脚本、样式与标签，识别常见中文编码），`maxChars` 1000～20000 默认 6000。遇到反爬（HTTP 401/403/412/429/503 或页面提示验证码 / 人机验证 / 访问受限 / Just a moment 等）时默认不自动打开浏览器，只返回失败原因并提示模型换来源或明确调用 `computer`；拒绝访问 localhost、内网 IP 及解析到内网地址的域名，手动跟随跳转并逐跳校验。主助手与各子助手都可用，查最新信息或核实原文时使用，回答重要结论时注明来源链接。
- 网页安全与虚假信息识别（`runtime/web-guard.mjs`，纯本地规则、无外部接口调用）：
  - **木马/钓鱼网站**：识别 `@` 伪装主机、西里尔/希腊同形或 Punycode 仿冒、品牌形近域名、非官方软件自称「官网下载」、非官方域名直指 `.exe/.msi/.bat/.apk` 等安装程序、破解补丁/激活工具/游戏外挂关键词、短链接与滥用后缀、公网 IP 裸链；网页正文含「关闭杀毒/加白名单/忽略安全警告后运行」或高风险域名索取密码+银行卡+短信验证码的钓鱼表单时，`web_fetch` 直接拦截（以 `网页抓取失败` 返回原因，不回传诱导指令正文），并在初始请求与每次 302 跳转前做同一网址检查；提示词明确禁止模型对安全拦截网址改用 `computer` 强开。
  - **广告/推广**：解析器识别 Bing `b_ad` 广告块与百度「广告」标注并提取 `mu` 展示落地域名；结合广告跳转域名与竞价参数（`msclkid`/`gclid`/`bdclid`）打 `【广告】`，招商加盟/厂家直销/领大奖话术打 `【疑似推广】`。
  - **虚假消息与来源分级**：识别诱导转发标题（震惊/刚刚/速看/马上删/紧急扩散等）、包治百病/稳赚不赔等虚假承诺、非官方非权威媒体站点借央视/卫健委/国务院等名义背书（综合门户转载只提示回溯出处，避免误报），并给每条结果标注来源属性（官方机构 / 权威媒体 / 学术文献 / 综合门户媒体 / 自媒体社区 / 一般网站）。标签为启发式线索分级而非绝对结论，要求疑似项经官方或权威来源交叉核实。

- 主会话标题与本会话子领域详情：顶部栏左侧固定显示主会话名称「助手身份」（默认「全领域智能助手」，可在设置中修改，显示名称取第一行，只用于顶部栏普通主会话名称，左侧品牌与窗口标题固定不变；切换或新建普通会话都始终显示这个名称，不随会话标题变化；进入「领域专家」对话会话时顶部栏临时显示「<专家名> · 专家对话」，切回普通会话立即恢复助手身份名称）；顶部栏在主会话名称旁紧挨显示「本会话子领域 N 个」，N 为本会话已派发的子领域任务数量（每个 `dispatch_task` 各计 1 个，同领域并行任务分别计数，新会话或未调用时为 0），点击展开/收起子领域列表；点击顶栏主会话名称按钮：查看子领域分会话时退回当前主会话主线程，在专家对话或专家草稿中则切回最近的主助手会话（无历史主会话则新建空白主会话）；**只有点击右侧列表中的对应子领域（领域标题或子任务卡片的「进入分会话」）才会切换到该子领域分会话**（视图展示任务内容、子领域工作步骤参数与返回、子助手结论与交付文件，点「返回主会话」或切换/新建会话自动回到主会话）；子领域面板展开逐个列出本会话派发的子领域任务（显示「子领域名 · 任务标题」，未调用时提示「本会话暂未调用子领域」），点击某个子领域名字即切换到该子领域分会话并收起列表；分会话视图内展示该子领域的任务内容、工作步骤与工具参数返回、结论与交付文件，运行中实时更新，刷新或重开会话从 `data\subtasks\` 记录还原。服务端为每个活跃会话在内存维护当前轮 `liveTurn`（已输出正文段、reasoning、已执行/运行中工具条目、子任务状态与工具步骤），`GET /api/sessions/:id` 附带 `liveTurn` 并合并实时子任务；前端切走再切回会先清理旧 `live` 定时器，再用 `liveTurn` 重建当前轮内容并把后续 SSE 接到新视图，不再出现流式正文和工具进度消失。工作步骤默认折叠，点击标题栏可展开/收起，结束后标题栏保留一行汇总统计。顶栏主会话名称旁并列「本会话子领域 N 个」与「计划与执行 N」两个折叠胶囊：「计划与执行」默认收起不占正文空间、点胶囊才展开面板查看详情，再点胶囊、点面板外或按 Escape 收起；运行中的会话项带「停止」按钮，点击只停止该会话，不切换当前会话。输入框发送位在任务运行期间直接替换为实心「停止」按钮（原「发送」按钮隐藏，位置与宽度保持不变），点一下即停止当前会话正在执行的任务（含未答选项卡一并收尾），停止结束后恢复为「发送」；运行中在输入框按 Enter 仍可发送新指令插队打断。左侧「历史会话」右侧「多选」进入多选模式（可勾选或「全选」，运行中的会话不可勾选，点「取消」或「退出」离开多选），点「删除」确认后调 `DELETE /api/sessions` 传 `{ ids }` 只批量删除所选会话，未选中的会话保留；原「删除所有会话」入口已撤除。会话列表徽标按来源显示：从领域专家入口创建的会话显示该专家名徽标，定时任务会话显示「定时」标，普通会话不带徽标也不带磁盘路径标；软件每次启动也默认进入新会话页，不自动打开历史会话。

## 运行保障

- **运行期间阻止系统休眠**：有会话正在执行任务时，后端用随包 `pwsh` 常驻线程调用 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` 阻止 Windows 系统休眠；任务完成、停止或服务关闭时立即结束该进程，系统原有休眠策略不受影响。`/api/health` 的 `sleepBlocked` 反映当前状态。
- **启动龙吟音效**：桌面端启动显示祥龙启动页时播放随包 `web\dragon-roar.wav` 龙吟音效（约 2.4 秒），系统若拦截自动播放则静默跳过，不影响启动。
- **关闭助手提醒**：关闭桌面端窗口时弹出确认框「继续运行 / 退出助手」，选「继续运行」保持窗口与服务运行，选「退出助手」才退出后端；系统自动退出（如服务异常）不会再重复询问。
- **主窗口编辑菜单**：主窗口支持 `Ctrl+C/X/V/A` 快捷键，输入框与文本区右键弹出「剪切 / 复制 / 粘贴 / 全选」菜单（与内置编辑器窗口一致）；每段助手正文上方右侧带「复制」按钮，点击复制该段完整原文并提示「已复制」。
- **提问卡超时保护**：主助手调用 `ask_user_question` 后最多等待 5 分钟（可用 `TY_ASK_TIMEOUT_MS` 覆盖，测试用毫秒）；超时自动关闭提问卡、提示模型按合理假设继续并释放会话，不会让任务永久挂起或导致会话删不掉。超时结果在记录中标记 `timedOut`，重新打开会话时显示「已超时，未作答」。

## 定时任务

- 入口：左侧栏「＋ 新会话」下方的「定时任务」按钮（带启用数量角标），打开定时任务面板后点「＋ 新建定时任务」。
- 支持四种调度：每天（HH:MM）、每周（星期几 + HH:MM）、按间隔（1～525600 分钟）、指定时间执行一次（成功执行完成后才自动停用；瞬态失败按 1/5/15/30/60 分钟退避重试，默认最多重试 5 次，仍失败或遇到未配置模型、401/403 等确定性错误则停用并标记需人工处理）；可填写任务名称与任务内容（到点发给助手的指令）。
- 每个任务固定复用一个标题为 `[定时] 任务名称` 的会话（任务改名时同步更新标题，首次执行失败且未留下消息的空会话会自动清理），重复执行不会再刷满侧栏与 `记录\`；面板支持立即执行、编辑、暂停/启用、删除、打开结果会话，显示下次执行时间、上次执行结果与最近错误。
- 定时任务在无人值守下运行：不弹窗向用户提问（模型会收到提示按合理假设继续），工作区外操作默认拒绝（除非设置里已是「全部权限」）；任务记录存 `data\schedules.json`（原子写入，重启保留），周期任务错过超过 10 分钟则不补跑，单次任务错过会在启动后补跑一次。
- 服务端定时器只监听本机，前端每 10 秒自动刷新定时任务状态与会话列表。

## 自动化任务

- 入口：左侧栏「定时任务」下方的「自动化任务」按钮（带已保存任务数量角标），打开面板后点「＋ 新建自动化任务」。
- 可填写任务名称、任务计划、操作规程、交付与验收要求（后两项可选）；任务保存到 `data\automations.json`，面板支持保存、编辑、删除、立即执行与查看上次会话；点击执行后新建「[自动化] 任务名称」会话并立即流式运行。
- 安全提醒：面板顶部固定显示高风险提醒（含电脑键鼠/剪贴板与软件操作风险）；每次点击「执行」——无论来自编辑器还是已保存任务列表——都会弹同一个确认框，不再使用可持久勾选的「我已了解风险」复选框。确认开启后，本次自动化任务运行期间不再弹窗请求授权：工作区外文件读写、终端命令、电脑控制与启动本机软件均由服务端自动放行，不修改全局权限设置，新任务需重新确认。
- 执行原则与硬底线：开启后以完成任务为目的，连续失败、无进展、需要确认或工具报错都不会自动停止，模型纯文本回复也不会直接结束本轮；完成后调用 `finish_automation` 提交总结（未调用时连续多轮纯文字无动作视为完成），或由用户点击「停止」终止；上下文持续超限无法压缩也会终止并告警。硬底线不放松：读取/泄露/改写密钥与令牌、写入或删除程序自身文件与 data 核心状态数据（config.json、automations.json、sessions、subtasks、changes、tools 等）、格式化磁盘/清空盘根/卷影/启动项/系统服务/计划任务/杀软配置/本地账户/iex/takeown/icacls/编码命令/直接执行脚本文件（含无扩展名或任意扩展名，以及 node/python 带脚本路径或 `-m` 模块参数如 `python -m pip`）/内联解释器代码（node -e、python -c）/点源脚本/`& $变量` 动态执行（查装包请直接用 `pip` / `npm` 命令，不写 `python -m pip`）/`[IO.Directory]::Delete` 等系统级破坏命令、修改权限设置或绕过安全规则，一律直接拒绝，不弹窗也不自动放行；自动化模式还禁止创建、更新或执行自定义工具，禁止 `tool_manager` 的 `run_tests` / `fix_bug`、禁止写删 `test/` 与 `test-lib/`，`type`/`key` 键鼠输入禁用，启动程序禁止解释器与脚本宿主。命令文本过滤只是辅助兜底、不是完整沙箱隔离。
- 自动化执行不支持中途提问弹窗：`ask_user_question` 会提示模型按任务计划、操作规程与已有信息合理假设继续并在结果中说明；运行中可点「停止」中断。服务端要求请求显式携带 `acceptAutomationRisk: true`，否则拒绝执行；任务列表返回服务端统一生成的展示全文（`displayText`），与注入模型的字段同源。

## 内置 Markdown 编辑器

- 入口：桌面端左侧栏「Markdown 编辑器」、菜单「工具 → Markdown 编辑器 / 打开 Markdown 文件…」（快捷键 `Ctrl+Shift+M`），或资源管理器右键 `.md` 选「打开方式 → 全领域智能助手」。
- 复用本地 MD Studio 编辑界面，由 Electron 另开独立窗口，不启动外部浏览器、不依赖 `MDStudio.exe`；支持目录树、最近文件、按文件名/全文搜索、编辑与实时预览、常用 Markdown 快捷键、保存、`Ctrl+C/X/V/A` 与右键菜单。
- 读写由桌面壳本地文件服务直接完成：自动识别 UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE / GBK 与换行符，保存时保持原编码；文件被外部修改会提示冲突，关闭有未保存修改的文件会确认；图片/附件按本地资源读取。
- 启动时向 HKCU 注册 `.md / .markdown / .mdown / .txt` 的打开方式（只加入「打开方式」列表，不改系统默认关联）；卸载时安装程序会清理这些 HKCU 打开方式项（ProgId、Applications 键及扩展名的 OpenWithProgids / OpenWithList）；带文件参数启动时默认只打开 Markdown 编辑器窗口，不拉起主窗口和后端；编辑器窗口也找不到时回退正常启动。`second-instance` 也会把新文件交给同一进程。保存文件采用临时文件+原子改名，不再旁挂 `.bak`；单文件保存上限 8MB，超限提示按实际上限显示。

## 自我清洁与删除规则

- **临时文件自动清除**：每轮任务开始时在 `工作区\.tmp\<会话id>\<轮次id>\` 创建本轮独立临时目录（新旧两轮互不误删），并在运行时上下文中以「临时目录」告知主助手；每个子任务再使用独立子目录 `.tmp\<会话id>\<轮次id>\sub-<子任务id>\`，子任务结束时立即清理自己的子目录，不等待主轮结束。`run_powershell`、自定义工具、`computer` 默认截屏/录屏的 `TEMP/TMP` 都指向各自临时目录。临时脚本、中间文件、转换缓存一律放这里；本轮正常结束或异常中止时，主循环 `finally` 只删除本轮临时目录并兜底清掉未清理的子任务子目录，同时在主会话工作进程记录写入「自动清理临时文件 N 个」。服务启动时只清掉超过 24 小时的遗留 `.tmp\` 子目录，避免误删其他实例正在用的目录；最终交付物仍写 `输出\` 或任务指定路径，不会被清理。也可以在输入框手动发送「清理临时垃圾」或 `/clean`，立即清空工作区 `.tmp\`（正在运行的其他会话临时目录会保留），不调用模型，并在对话里写入清理数量。
- **删除先回收站**：删除文件/文件夹统一用内置 `delete_file` 工具，默认调用 Windows 回收站（`Microsoft.VisualBasic.FileIO.FileSystem` 的 `SendToRecycleBin`），返回「已移入回收站（可恢复）」；移入回收站失败时返回失败原因，绝不自动改为永久删除。
- **永久删除需明确命令**：只有用户最新消息明确说「彻底删除 / 永久删除 / 真正删除 / 不进回收站 / 清空回收站」等硬词，或设置里的工程执行规则（`engineeringRules`）已明确授权直接清除且用户本次要求删除/清理的是垃圾、临时、缓存、中间产物、草稿或残留（否定句如「不要彻底删除」「别删了」不算），或先移入回收站后用户明确说彻底删除，才可传 `permanent=true`；普通「删掉 / 删掉吧 / 清理」不触发。工程规则授权仅限垃圾类目标，不能凭规则自动永久删除「报告/文档/原始素材/交付成品」等非垃圾目标。主循环按用户最新消息与工程执行规则算好授权并透传给子助手，子助手不再按任务单文本自行判断；未明确要求时直接拒绝永久删除并提示先走回收站；工作区根目录与磁盘根目录禁止删除。提示词同时禁止用 `run_powershell` 的 `Remove-Item` 绕过回收站。
- 上述临时目录、`delete_file`、回收站与共享执行规则由 `SUB_SHARED_RULES` 统一注入所有子助手，`preset.md` 只保留领域四段内容，不再每份重复；子助手沿用主会话同一清理模块与安全校验（拒绝 `.tmp` 根外路径与符号链接），在子任务结束时先清理自己的子目录，并写入子任务记录的 `tempDir` / `tempCleaned`；主轮次 `finally` 再整体兜底；`tool_manager scan_local` 与自定义工具保留名单已加入 `delete_file`，自定义工具无法覆盖内置删除工具。

## 上下文压缩与工作进程记录

- 上下文默认在占用窗口达到 **80%** 时自动压缩，可在「设置 → 上下文压缩」开关并调整阈值（50%～95%，步长 5），配置存 `data\config.json` 的 `context: { autoCompact, compactPercent }`。- 也可以在输入框手动发送「压缩上下文」或 `/compact`，不检查自动阈值与开关，立即用当前模型生成摘要并写入检查点（摘要模型调用失败时在对话中提示原因，不进入主对话模型）；命令只识别明确的短命令，普通句子不会被拦截。
- 压缩前先用当前模型生成交接摘要（已完成事项、关键结论、文件路径、未完成事项与下一步），把摘要写入会话 `context.summary`、压缩检查点 `context.compactedThrough`，并作为「【上下文压缩摘要 · 第 N 次】」注入后续请求的运行时快照（放在本轮用户消息之前，不写入静态 system）继续当前任务；保留最近约 20% 窗口的对话且至少保留最近一个完整消息组（末尾 tool 结果连同对应的 assistant tool_calls 一起保留，不会一次删空），切割点避开 `tool` 消息，保证各协议角色序列合法；Anthropic 相邻 user/assistant 消息自动合并，存量坏会话由 `cleanMessages` 合并相邻 user。压缩后若仍接近阈值，本轮不再重复压缩并提示调低阈值或换更大上下文窗口模型；子助手沿用主会话同一压缩实现（`compactMessageList`）与同一 `.tmp` 清理规则（`cleanup.mjs`）：子任务临时目录结束即清，主轮次 `finally` 兜底。
- 会话维护「工作进程记录」`session.worklog`（最新 160 条）：记录用户要求、助手输出、工具调用结果、派单与压缩事件；每轮注入最近 14 条到运行时快照，压缩摘要和进程记录一起保证连续执行；摘要与真实文件/工具结果冲突时以实际读取结果为准。

## 缓存命中优化

- **静态 system + 易变快照分离**：主助手的 system 只放固定 persona（跨轮不变），运行时快照（当前时间、工作区、工作进程记录等）放到 messages 中本轮用户消息之前，每轮刷新但位于上一轮稳定历史之后，不会冲掉上一轮已缓存的 `tools + system + messages` 前缀；同一轮内快照冻结，工具结果只追加在尾部。子助手系统提示在子任务内同样保持不变。
- **Anthropic 显式缓存断点**：在工具列表最后一项、system 固定块、最后一条消息内容上设置 `cache_control: { type: 'ephemeral' }`（3 个断点），静态 system 与截至上一轮的消息前缀跨轮命中，消息断点随工具步骤增量命中。
- **Gemini / Responses 协议兼容**：Gemini 流式按函数调用 id/槽位聚合，不因分片重复递增 index，并回传 assistant `thoughtSignature`（文本与工具调用）；Responses 流式用 `item_id`/`call_id` 映射稳定 index，回传上一轮 reasoning item（`id` + `encrypted_content`），不再丢失推理块。
- **OpenAI 缓存路由 key**：调用 OpenAI 官方接口（`api.openai.com`）的 Chat Completions / Responses 时发送会话级 `prompt_cache_key`（主助手按会话 id，子助手按「会话 id + 领域 id」）；其他兼容网关不发送未声明字段，避免 400。
- **缓存用量字段兼容**：统一解析 `cache_read_input_tokens`、`prompt_cache_hit_tokens`、`prompt_tokens_details.cached_tokens`、`input_tokens_details.cached_tokens`、`cachedContentTokenCount`，主助手、子助手、上下文压缩摘要与界面缓存命中统计都能正确计入。

## 文案写作去除 AI 味

- 去 AI 味专属技能并入 `office`（通用办公）领域，见 `builtin\domains\office\SKILL.md` 的「办公与文书」二级领域章节下「去除 AI 味」段：禁用「随着……的发展」「在当今……时代」「在这个快节奏的时代」「综上所述」「总而言之」「由此可见」「值得注意的是」「让我们一起……」等万能开头/结尾与「赋能 / 抓手 / 闭环 / 生态 / 打造 / 助力 / 全方位 / 多维度 / 深度融合 / 持续发力 / 注入新动能」等空洞套话；「不是……而是……」只禁止连续、模板化套用，偶发单次可用；禁止三连排比、固定「观点—解释—总结」结构和滥用破折号、emoji；要求多用短句、具体场景、动作与数字，段落长短交错，先删套话再补细节，并附改稿清单；由专属工具 `copy_deai_clean` 输出 AI 味指数（0～100）诊断并清洗套话/机械序号/虚词/大词底稿、`copy_text_audit` 扫描套话与极限词，`preset.md` 要求先清洗底稿再按清单补人味细节，不重复抄录禁词表。
- 文档类硬口径：共享规则统一要求正式文档与 PDF 默认 A4 纸、便于打印，全文简体中文与标准字体（宋体/仿宋/黑体），禁止异形字/艺术字/繁体/自造字形，交付 PDF 必须保留可修改源文件（`.md`/`.docx`）并由源文件导出，只交 PDF 不算完成；`office`（通用办公）的 `SKILL.md` 按「二级领域」分章汇总原 6 个二级领域（办公与文书、营销与创意、数据与调研、财务与人力、法律合规、教育教学）的完整技能正文，工具总表合并为一张 36 工具表。环境探测由共享规则统一要求 `Get-Command python, py, node, pip, pandoc, soffice, ffmpeg, 7z -ErrorAction SilentlyContinue` 与 `pip show python-docx openpyxl python-pptx matplotlib pandas`（数据分析与图表章节含 matplotlib/pandas 探测），缺库按本机可产出的格式降级并说明，不反复安装、不谎称已生成未产出的文件；自动化任务下同样只用这两种探测方式。

## 领域专家入口（左侧栏直聊专家）

- **入口**：左侧栏功能区的「领域专家」按钮，打开「领域专家 · 选择专家直接对话」面板。
- **选择专家**：面板只展示 9 个一级大类专家卡片（固定按 `PRIMARY_DOMAIN_IDS` 过滤，不混入旧兼容域条目；含简介、二级领域标签、专属工具数量），支持按专家名、二级领域或工具名实时筛选；点击专家卡片或「进入专家对话」即进入与该领域专员的直接对话。底部「动态专项专家」输入框可输入任意未内置领域名称（如「汽车维修」「咖啡烘焙」），立即进入该动态专项专家对话。覆盖安装升级时安装脚本 `[InstallDelete]` 会先清空 `{app}\builtin\domains\*` 再写入当前 9 个一级大类目录（安装前递归解除旧目录 ACL 拒绝锁），避免旧版废弃领域目录残留混入。
- **对话与任务发布**：进入专家对话后，顶部栏显示「<专家名> · 专家对话」，输入框提示直接向该专家提问或发布任务。与主从派单不同，这里是**用户与该领域专家的多轮直接对话**：`runtime\expert-chat.mjs` 复用 `runSubAgent` 的工具循环、自适应工具加载、上下文压缩与失败守卫，以该专家 `preset.md` + `SKILL.md` + `SUB_SHARED_RULES` 为系统提示（并附【专家直聊模式】规则，明确优先于派单/任务单/向主助手回报口径；运行时快照用「本轮用户要求」而非「任务单正文」标签），并把此前各轮的用户输入与专家最终正文答复作为多轮上下文续接（自动剥离中间工具调用对，不产生孤立 tool_call）；流式 `delta` / `segment` / `tool` / `usage` / `done` 事件直接经 `/api/sessions/:id/chat` SSE 推给现有聊天界面。
- **不落盘空会话与历史回看**：点击专家卡片只进入本地「专家草稿态」（`state.pendingExpert`），尚未在磁盘建会话；发出第一条消息时才调 `POST /api/sessions`（传 `expertKey`）创建带 `session.expert = { key, name }` 的会话再流式对话，符合「空白新会话不保存」。会话落盘为普通 OpenAI 形状的 user / assistant / tool 消息（带 `at`、`turnId`），重开会话按原生渲染还原文本与折叠工具步骤；侧栏会话项徽标直接显示该专家名称（来源专家标），普通主会话不带徽标或磁盘路径标。专家对话同样按 `subModels` 里该大类的模型配置走（未配置跟随主模型），专家对话中创建的工具归属该专家领域（`domain:<id>`），遵循「谁创建归谁」。

## 自我进化（工具创建与融合）

- 助手遇到现有工具不够用的任务时使用 `tool_manager`，顺序固定：先 `action=scan_local` 扫本地（内置工具、已融合自定义工具、工作区脚本、本机可用命令行）→ 本地没有再做 `action=search_open` 搜网络开源工具 → 仍无合适方案才 `action=create` 创建自定义工具。
- 开源工具安全要求：网上找到的开源工具/代码必须先审核来源与源码（代码行为、网络请求、文件/系统权限、依赖脚本、许可），确认无恶意行为后才可下载、运行或封装；不得直接下载运行未经审核的代码，发现混淆、隐蔽外联、窃密、勒索、破坏等行为立即放弃并告知用户。
- 自定义工具支持 `powershell` 与 `node` 脚本，参数从环境变量 `TY_TOOL_ARGS`（JSON）读取、结果打印到标准输出；子进程环境不暴露 `TY_DATA_DIR` 等运行时内部路径。**「谁创建归谁」归属规则**：`tool_manager` 创建时记录调用者归属 `owner`（主助手为 `master`，内置/动态领域子助手或专家直聊为 `domain:<领域id小写>`，`ownerLabel` 显示中文归属名）——主助手创建的归主助手，某领域创建的归该领域专属（含同一动态领域哈希 id 的后续任务），不同归属的工具在 `createFileTools` 候选中互不可见、互不可调用，跨归属 `tool_manager delete` 直接拒绝；只有 `saveCustomTool` 不指定归属（历史旧工具）才落为 `shared`（公共共享），对主助手和所有子助手均可见。同一归属同名更新会明确返回「已覆盖同名自定义工具」并覆盖该归属脚本；不同归属允许同名共存，脚本名分别为 `<name>.mjs|.ps1`（主助手/公共共享）与 `<name>--<领域id>.mjs|.ps1`（领域专属），更新或删除只清理本归属脚本且确认无其他条目引用，绝不覆盖或误删其他领域同名脚本。`GET /api/tools` 返回每项 `owner` 与 `ownerLabel`，`DELETE /api/tools/:name?owner=<归属key>` 精确删除某一归属条目（不带 `owner` 兼容按名字删）。自定义工具以当前用户完整权限运行、无法静态审计：普通权限下创建、更新、删除和执行前都必须经用户确认；自动化任务模式下禁止创建、更新、删除和执行自定义工具（直接返回硬底线保护）。
- 进化边界：助手只能新增/更新自定义工具与记录真实 BUG 修复，**不得自行修改预设（`builtin\domains`）、权限设置（`config.json` 的 `permissions`）与底线规则（系统提示词）**，也不得创建绕过权限、提权或突破底线的工具；自我修复也不得借机改这些。
- 自身资产保护：`runtime\self-assets.mjs` 界定程序自身资产（`server.mjs`、`start.ps1`、`package.json`、`runtime\`、`builtin\`、`web\`、`shell\`、`desktop\`、`scripts\`、`tools\`、`data\config.json`、`data\secrets.dat`/`data\secrets.json`、`data\.session-token`、`data\automations.json`、`data\sessions\`、`data\subtasks\`、`data\changes\`、`data\tools\` 及 `TY_DATA_DIR` 下的同类路径）。仅工作区权限下，`write_file` / `delete_file` 命中自身资产，或 `run_powershell` 命令用写/删/移命令或重定向（`>` / `>>`）指向带程序根目录绝对前缀的自身资产路径，都会强制弹窗申请用户确认；文本层不再用裸目录名匹配，工作区里的 `web\index.html`、`scripts\build.ps1`、`package.json` 等不会被误伤。数据目录核心状态在 `write_file` / `delete_file` 中任何权限模式都直接硬拒绝。读取 `data\secrets.dat` / `secrets.json` 或调用 ProtectedData 解密会拦截；根目录字面量与写操作同时出现（含变量拼接）也会触发确认。
- 程序文件自我保护：`runtime\integrity.mjs` 在安装包安装完成时执行 `seal`，对程序自身代码目录、入口文件及根目录文件计算 SHA-256 基线，并把完整备份放在用户目录 `%LOCALAPPDATA%\全领域智能助手\protect\<根目录哈希>`（不写工程目录），随后立即执行 `lock`；`server.mjs`、`start.ps1` 与桌面壳在启动前调用 `startup` 校验，发现文件被改写、缺失或新增时先解除只读锁、从备份自动回滚并记录 `incidents.jsonl`，回滚失败则阻止启动；已锁定且校验正常时只做只读哈希校验、不解锁也不重刷 ACL，避免启动时遍历上千文件拖慢启动。校验通过后 Windows 上用 `icacls` 对安装根目录、`runtime` / `web` / `builtin` / `shell` / `scripts` / `tools` / `desktop` / `test` / `test-lib`、根目录入口文件与保护备份目录加只读锁：去掉继承权限，仅保留读取/执行，并拒绝写入、删除、改权限（`data` 用户数据目录不受影响，正常读取不受影响），关闭软件后仍保持；覆盖安装、卸载（`setup.iss` 自动解锁并重新 seal + lock）或手动 `unlock` 时临时解除。只有覆盖安装、卸载与自我进化写 `data\tools` 允许改动；设置页「程序文件保护」显示基线状态，并提供「一键回滚程序文件」（`GET /api/protection`、`POST /api/protection/rollback`）；命令行可运行 `runtime\node\node.exe runtime\integrity.mjs <seal|verify|status|restore|lock|unlock|startup> --root <程序目录>`，应急可用环境变量 `TY_INTEGRITY=off` 跳过启动校验。
- 密钥存储与备份：API 密钥用 Windows DPAPI 加密保存在 `data\secrets.dat`，只在进程内同步到环境变量，不写 `config.json` 和系统环境变量；旧版写在 HKCU 环境变量里的密钥在启动时迁入加密文件并清理。读写有进程内串行锁，避免并发覆盖；换机/重装解密失败时 `/api/config` 会返回 `secretsHealth.decryptFailed` 并在设置页提示。设置页「密钥与备份」可用口令导出 AES-256-GCM 加密备份（`POST /api/secrets/export`）并导入恢复（`POST /api/secrets/import`）；导出要求口令至少 12 位，密钥文件损坏或无法解密时拒绝导出空备份。
- 界面入口：左侧栏「自我进化」按钮打开「自我进化 · BUG 自我修复与工具创建」弹窗，列出已创建的自定义工具（显示中文归属与「谁创建归谁」说明，删除按该条目的 `owner` 精确删除并删工具脚本）与最近 BUG 修复记录；自我进化在任务执行中自动发生（遇到 BUG 或缺工具时自我修复与创建），此弹窗用于查看记录和管理已创建工具；对应接口 `GET /api/tools`、`DELETE /api/tools/:name?owner=<归属key>`、`GET /api/bugs`、`DELETE /api/bugs/:id`、`DELETE /api/bugs`。

## 自我修复 BUG

- 用户反馈软件故障/报错，或助手发现内置工具、自定义工具、流程配置缺陷时走自我修复流程：先 `tool_manager action=report_bug` 登记 `title / symptom / steps / error`，运行时在 `data\bugs.json` 生成 BUG 编号并记录应用版本、Node、平台与权限模式诊断（不记录密钥或会话正文）。
- 然后定位根因并做最小修复（改源码/配置前按规划确认规则先汇报获确认，用户明确说直接修除外），并补上对应回归测试 → 用 `action=run_tests` 自检 → 用 `action=fix_bug` 提交 `id / rootCause / filesChanged / summary`；自动化任务模式禁止 `run_tests` 与 `fix_bug`，普通会话与定时会话可用。
- `run_tests` 可选 `testFile` 只跑 `test/` 下已存在的单个 `*.test.mjs`（代码校验文件名，不能带路径穿越或额外参数），不传则跑全量；`fix_bug` 始终全量跑内置测试作为最终门禁，不接受模型传入命令、cwd 或超时。测试命令与目录由代码固定：在项目根（`ROOT`）用随包 `runtime\node\node.exe --test` 执行（最大 300 秒），因此工作区与软件目录分离时也能运行，定时任务里同样可用。`fix_bug` 只有内置测试退出码 0、测试数 > 0 且未超时/中止才标记 `fixed`（空目录或 0 个测试不算通过，安装包已收录 `test/` 与 `package.json`），失败则保持 `open` 并回传输出，不能假装修好，也不能用 `Write-Output ...; exit 0` 之类自填命令自证（schema 已移除 `verifyCommand` / `cwd` / `timeoutSec`）。
- 改动文件命中程序自身资产（如 `web/`、`runtime/`、`server.mjs`、`builtin/`、`data/config.json`）时，BUG 记录写入 `selfModified: true` 留痕；仅改工作区文件为 `false`。安装版程序目录运行期间有只读锁与哈希基线，热改程序文件会失败或被启动校验回滚；源码修复应在源码目录完成，重新打包安装后生效。
- 可用 `action=list_bugs` 查看最近 BUG 修复记录；界面左侧「自我进化」弹窗同步展示 BUG 修复记录与验证结果，用户可删除记录：每张记录卡有「删除」按钮单条删除（`DELETE /api/bugs/:id`，不存在返回 404），标题行右侧「清空记录」按钮（有记录时显示）一键清空（`DELETE /api/bugs`）；两种操作前端都先弹确认框，后端用原子写入更新 `data\bugs.json`。**删除只清历史记录本身，不回滚已修改的程序代码、不删除已创建的自定义工具。**

## 权限设置

- 默认权限为「仅工作区」：`read_file`、`list_files`、`write_file` 只能访问工作区内路径，`run_powershell` 的 `cwd`、`computer` 的截图保存路径与 `app` 的 `cwd` 也只能在工作区内。可在「设置 → 权限 → 执行权限」改为「全部权限」，配置存 `data\config.json` 的 `permissions.mode`（`workspace` / `full`）。
- 任务执行中越界会由服务端通过 SSE `permission` 事件弹窗申请提权（主助手与子助手共用同一弹窗），显示操作、位置与工具；用户可选「拒绝」「允许本次」「本会话全部允许」。
- 控制电脑同样必须确认：任何 `computer` 动作执行前通过 SSE `permission`（`kind: "computer"`）弹窗「请求控制电脑」，按钮为「拒绝」「允许本轮」「本会话允许控制电脑」；允许本轮后当前轮后续电脑操作不再弹窗，本会话允许仅在本会话内存中放行电脑控制，不修改文件权限；即使全局是「全部权限」控制电脑仍会提示；定时任务无人值守无法弹窗，直接拒绝电脑控制，且不继承该会话历史上授予的临时权限。
- 例外仅限用户在「自动化任务」面板明确确认风险后启动的自动化任务：该次运行内文件越界、终端命令、电脑控制与启动本机软件的授权自动放行，不弹窗、不改全局权限设置，也不影响其他普通会话；硬底线项仍直接拒绝（见「自动化任务」章节）；未确认风险的请求会被服务端拒绝。数据目录核心状态（`config.json`、`secrets.dat`、`.session-token`、`automations.json`、`sessions\`、`subtasks\`、`changes\`、`tools\` 等）在 `write_file` / `delete_file` 中任何权限模式都直接拒绝修改；`isSelfAssetPath` 已覆盖这些路径，`start.ps1` 复用已运行实例前会比对健康检查返回的 `dataDirHash`，不匹配时换下一可用端口启动新实例。
- 「允许本次」仅放行当前操作；「本会话全部允许」将当前会话在服务端内存中临时提权，本会话后续越界不再弹窗，不改全局配置；服务重启、删除会话或保存「仅工作区」设置后清空临时提权。
- 拒绝后工具返回「权限不足」说明给模型，模型不得换工具绕过；提示词同时写入当前权限状态。`computer` 的 `app` 在非全部权限下，启动可执行/脚本（exe/cmd/bat/ps1/com/msc/vbs/scr/psm1）、cmd/powershell/pwsh 或目标/参数命中高危命令时也会弹窗；已知边界：`run_powershell` 只限制 `cwd`，没有完整静态沙箱，但命令文本中的系统级高危操作（格式化、卷影、Run 启动项、schtasks、服务、杀软、iex、net user、takeown）、自身资产写删改、工作区外绝对路径删除/`..` 越界/Push-Location 切换以及读取 `secrets.dat` 或调用 ProtectedData 都会强制弹窗；需要严格隔离时请保持「仅工作区」。

## 身份与执行规则

- 「设置 → 身份与执行规则（选填）」有三项：**工程执行规则**、**用户身份**、**助手身份**（存在 `data\config.json` 的 `engineeringRules`、`userIdentity`、`assistantIdentity`，每项上限 4000 字）。
- 工程执行规则和用户身份默认留空、留空不注入；助手身份默认「全领域智能助手」，清空保存会回退默认。三项填写后在运行时快照里分别以「【工程执行规则】」「【用户身份】」「【助手身份】」注入主助手和全部子助手的系统提示，随保存即时生效，不改固定预设；助手身份第一行作为顶部栏主会话名称（左侧品牌和窗口标题固定为「全领域智能助手」，不随设置变化）。

## 本地知识库（设置 → 知识库，选填）

- 在「设置 → 知识库」填本地资料目录路径（支持「浏览…」选择、清空停用；留空不启用，保存时校验目录真实存在）。支持 `.md/.markdown/.txt/.csv/.tsv/.json/.yaml/.yml/.xml/.html/.htm` 文本资料（单文件 ≤1.5MB，UTF-8 与 GB18030/GBK 中文文本自动解码兼容），自动跳过依赖目录、隐藏目录、二进制与密钥文件（`secrets.dat/json` 等）。知识库目录**严格只读**，不写入、不修改库内文件。
- **先查知识库双保险**：① 每轮提问后后端先用问题关键词自动检索知识库，把命中片段与「【知识库优先规则】」注入主助手、派单子助手与领域专家直聊的运行时快照（模型作答前上下文里已带预检索资料）；② 只要配置了知识库目录，主助手与全部子助手都常驻预载 `knowledge_search` 工具（传 `query` 换关键词深查，传 `file` 读知识库内单文件全文前 2 万字，`maxResults` 控制返回份数），结果带来源相对路径、完整路径、行号与上下文片段。
- **回答口径**：知识库命中且相关时优先按原文作答并注明来源文件；预检索和 `knowledge_search` 换词复核均无结果时须明确说「知识库未检索到相关内容」，再用通用知识或其他工具处理，不得把通用常识冒充知识库内容。

## 9 个一级大类专家（含二级领域标签，支持任意未内置领域动态兜底）

按全领域分类框架定为 9 个一级大类专家，二级方向作为大类下的领域标签（`subFields`），46 个专属工具全部保留在大类工具集内按任务自适应加载：

| order | id | 一级大类专家名称 | 二级领域（subFields） | 专属工具数 |
|---|---|---|---|---|
| 1 | office | 通用办公 | 办公与文书、营销与创意、数据与调研、财务与人力、法律合规、教育教学 6 个二级领域 | 36 |
| 2 | tech | 工程与技术 | 编程开发、软件工程、工程制造、机械与材料工程、电气与电子工程、土木与建筑工程（含 `code_project_map` 项目结构画像、`code_search` 代码全文搜索、`code_edit_file` 单文件块替换、`code_batch_replace` 跨文件批量替换、`code_syntax_check` 多语言语法体检、`code_symbol_scan`、`code_diff_apply` 7 个软件开发工具与 3 个工程算量工具） | 10 |
| 3 | science | 自然科学与数学 | 数学、统计学、物理学、化学、天文学、地球科学、生物学、生态学、海洋科学、大气科学、地理学 | 0（共享 Office+通用工具） |
| 4 | health | 生命健康与农业 | 基础医学、临床医学、药学、护理学、公共卫生、口腔医学、中医学、康复医学、农学、林学、畜牧学、水产学、食品科学、兽医、园艺、植物保护 | 0（同上） |
| 5 | social | 社会科学 | 经济学、管理学、社会学、政治学、心理学、传播学、国际关系、公共管理、军事学、人口学、人类学（法学实务工具在通用办公） | 0（同上） |
| 6 | humanities | 人文与艺术 | 哲学、文学、历史学、语言学、考古学、宗教学、艺术学、音乐、美术、戏剧影视、舞蹈、文化研究 | 0（同上） |
| 7 | frontier | 交叉与前沿领域 | 数据科学、认知科学、环境科学、材料科学、脑科学、量子信息、金融科技、数字人文、区域国别研究、可持续发展、生命信息、智能科学、复杂系统 | 0（同上） |
| 8 | public | 社会与公共事务 | 公共政策、社会治理、应急管理、社会保障、公益慈善、城市规划、乡村振兴、环境保护、国际发展、社区治理 | 0（同上） |
| 9 | culture | 文化与生活方式 | 出版、传媒、广告、文博、体育、休闲、时尚、饮食、家居、收藏、非遗、文旅 | 0（同上） |

分类框架中重叠的「应用行业与职业领域」与「通用基础能力」不单独建子助手专家（分别并入通用办公及各大类的职业场景方法与通用能力）。每个内置一级大类专家都有独立专属技能（`skillName = <名称>专属技能`）：`SKILL.md` 写本大类的实战流程、工具打法与交付规范，9 份内容互不相同；`office` 的 `SKILL.md` 按 `## 二级领域：…` 分 6 章完整保留原 6 领域技能正文，`tech` 分「编程开发」「工程制造」两章并附扩展工程技术方法。子助手运行时固定注入预设 + 本大类专属工具说明（无专属工具的大类由共享规则列出共享 Office/通用工具）+ 本大类专属技能。`resolveDomain` 支持按 `id`、大类名、`subFields` 二级领域名、别名解析；`/api/domains` 与 `/api/status` 返回 `subFields`、`skillName`、`skillDesc`、`tools` 摘要，主助手领域目录列出大类、二级领域标签、专属技能与工具，设置页子模型列表同步展示。

**全助手共享 Office 与日历工具（10 个）**：定义在 `runtime\office-tools.mjs` 的 `createOfficeTools`，统一注册进 `createFileTools`，主助手与全部内置/动态领域子助手都能直接调用。基于 `runtime\office-suite.mjs`（纯 Node zlib 实现 ZIP/OOXML，零第三方依赖）直接生成、读取与替换 `.docx`、`.xlsx`（含真公式与多工作表）、`.pptx`；`office_convert` 通过本机 Office / WPS COM（PowerShell STA）或 LibreOffice 导出 PDF 与格式转换（未安装对应软件时如实报错，不伪造 PDF）；`calendar_ics_create` 生成符合 RFC 5545 规范的 `.ics` 日程文件（CRLF 行尾、特殊字符转义、VALARM 提前提醒与 RRULE 重复规则）。其中写入类工具（`OFFICE_WRITE_TOOL_NAMES`：`office_word_create`、`office_word_replace`、`office_excel_create`、`office_ppt_create`、`office_convert`、`calendar_ics_create`）与 `write_file` 一样在未确认执行阶段（`approvedExecution=false`）被工具层拦截，路径限定工作区内（越界走提权确认）。

**领域专属工具（42 个，全保留在大类内自适应加载）**：每个领域在 `domain.json` 的 `tools` 数组声明 `[{ name, description, parameters, writes? }]`，实现放在 `builtin\domains\<id>\tools\run.mjs`（`office` 36 个、`tech` 6 个，7 个纯学科/生活大类无独占子进程脚本工具；纯 Node ESM，按环境变量 `TY_TOOL_NAME` 分发、`TY_TOOL_ARGS` 读 JSON 参数——参数 JSON 超过 8000 字符时自动落临时文件经 `TY_TOOL_ARGS_FILE` 传递并在结束时清理，避免 Windows 环境块 32KB 上限截断整套试卷或大补丁；`TY_WORKSPACE` 限定工作区；正常 stdout 由 `runtime\domain-tools.mjs` 包装为 `【领域名 · 工具名】执行完成` 前缀，失败返回以 `执行失败` 开头文本与退出码 1）。运行时通过 `spawn(process.execPath, [runner])` 子进程隔离执行（默认 30 秒超时，密钥环境变量按 `secretEnvNames` 剔除）。其中 **12 个直接交付硬核成果文件的专属工具**归属如下：

| 归属大类 | 交付工具 | 直接产出 |
|---|---|---|
| office（通用办公） | `govdoc_redhead_docx` | GB/T 9704 风格红头公文 Word（红色机关标志、六角括号字号、红线、上 3.7/下 3.5/左 2.8/右 2.6cm 版心、三号仿宋 28.8 磅行距、黑体/楷体分级标题、版记） |
| office（通用办公） | `legal_revision_table` | 合同修订对照表 Word（四栏：条款位置 / 原条款原文 / 风险分析 / 建议修订条款） |
| office（通用办公） | `data_pivot_export`、`data_chart_render` | 筛选+分组聚合+多指标透视 Excel（汇总+明细双 Sheet）；柱状/折线/饼图 SVG 与 Edge/Chrome 无头渲染高清 PNG |
| office（通用办公） | `design_poster_render` | 海报/封面/Banner 矢量 SVG 源稿 + 高清 PNG 成品图（4 套配色、多尺寸预设、中文自动排版换行） |
| office（通用办公） | `edu_exam_pack` | 学生试卷 Word + 教师答案解析 Word + 题型与双向细目统计 Excel（自动核对题目分值合计与满分一致性） |
| office（通用办公） | `finance_loan_schedule`、`hr_payroll_sheet` | 等额本息/等额本金逐期还款计划 Excel（尾差调平、末期剩余本金归零）；工资与月度个税测算 Excel（加班费、社保公积金、专项附加扣除与七级税率表） |
| office（通用办公） | `marketing_plan_deck` | 营销方案汇报 PPT（多页可编辑幻灯片）+ 渠道预算与 CPM/CTR/CVR 转化测算 Excel |
| office（通用办公） | `research_report_docx` | 带信源安全与来源核验附录的正式调研报告 Word（自动接入 `web-guard.mjs` 识别木马/广告/来源类别） |
| tech（工程与技术） | `code_diff_apply` | 解析 unified diff 补丁：`dryRun=true` 只预检不写入，`dryRun=false` 正式写入/新建文件，单文件 hunk 冲突不改该文件并明确标记失败 |
| tech（工程与技术） | `engineering_boq_sheet` | 工程量清单计价 Excel（工程量×综合单价合价、分部分项合计、税金与含税总造价） |

`office`（通用办公）还包含 `copy_deai_clean`（去 AI 味清洗）、`office_date_calc`、`office_schedule_check`、`office_docx_style_audit`、`office_sheet_summary`、`data_profile_csv` 等专属工具；`tech` 还包含 `code_syntax_check`、`code_symbol_scan`、`engineering_material_calc`、`engineering_power_calc`。未声明 `writes: true` 的领域专属工具均只读文件或纯计算、不写文件不改系统，未确认执行阶段也可调用；声明 `writes: true` 的写文件专属工具与 `write_file` 一样在未确认执行阶段被工具层拦截，且写文件路径限定在工作区内。

## 自适应工具加载（用不到的不加载）

实现位于 `runtime\adaptive-tools.mjs`，主助手（`agent-loop.mjs`）与每个子助手（`subagent.mjs`）各自独立持有一个自适应工具集实例：

- **核心常驻 + 按任务预载**：主助手常驻 `dispatch_task` / `ask_user_question` / `read_file` / `list_files` / `write_file` / `run_powershell` / `web_search` / `web_fetch`（自动化模式追加 `finish_automation`；配置知识库时追加 `knowledge_search`）；子助手常驻 `read_file` / `list_files` / `write_file` / `run_powershell` / `web_search` / `web_fetch`（配置知识库时同样追加 `knowledge_search`）。每轮只把这些核心工具加上与当前任务关键词高相关的少量工具（`autoLoad` 最多 5 个，按名称区分性词与描述触发词打分，领域前缀与通用动词不参与打分避免误命中）的完整 JSON schema 发给模型。
- **目录全量可见**：静态 system 末尾附带 `catalogPrompt()`，列出当前未展开 schema 的工具名与一句话用途（每轮请求间保持静态，不破坏 prompt 前缀缓存）；已预载工具不重复列入该目录；子助手用 `excludeNames` 排除已在【领域专属工具】段完整列出名称与用途的领域工具，避免同一工具在固定提示词里列两遍。
- **`load_tools` 按需拉取**：模型需要某个未展开的工具时调用 `load_tools`（`names: [...]` 精确名加载，或 `keyword: '...'` 按用途关键词匹配），工具结果回执列出已加载项，下一轮请求的 `tools` 立即带上这些 schema。无参或没命中时返回可加载工具目录文本，不会被失败守卫误判。
- **直接调用兜底**：即使模型不经 `load_tools` 直接凭名称调用未展开的工具，本地执行层也照常执行，并通过 `activate(name)` 把该工具自动补入后续轮次的 schema。schema 裁剪只减少模型上下文开销，绝不裁剪实际可用能力。
- **领域工具边界**：子助手与专家直聊的候选目录 = 通用文件/终端/电脑/网络工具 + 10 个共享 Office/日历工具 + 本领域专属工具 + 归属本领域（`domain:<id>`）及公共共享（`shared`）的自定义工具（主助手的候选为通用工具 + 归属 `master` 及 `shared` 的自定义工具；其他领域专属自定义工具不进入候选目录）。跨领域专属工作由主助手通过 `dispatch_task` 派给对应领域子助手，避免一个子助手把所有领域工具都装进上下文。运行中新增的自定义工具会在下一轮 `setSchemas` 自动进入候选目录。

新增领域：在 `builtin\domains\` 下建目录，放 `domain.json`（`id / name / brief / skillName / skillDesc / subFields / keywords / aliases / order / tools`）、`SKILL.md`（该领域专属技能）、`preset.md`（该子助手独立系统预设，照现有文件格式写；缺失时回退用 SKILL.md）；有专属脚本工具时再放 `tools\run.mjs`（无专属工具的领域 `tools` 为 `[]`、可不放 `run.mjs`），重启生效，无需改代码。未放入目录的任何新领域名仍由动态专项专员兜底承接。

## 目录结构

```
D:\全领域智能助手
├─ server.mjs             HTTP 服务 + SSE 会话接口
├─ start.ps1              网页版启动
├─ desktop\全领域智能助手.exe    Electron 桌面壳
├─ shell\                 壳源码（main.mjs 启停后端与窗口、mdstudio-window.mjs 内置编辑器窗口、registry-openwith.mjs 打开方式注册、preload.cjs、splash.html、package.json）
├─ tools\mdstudio\index.html  内置 MD Studio Markdown 编辑界面（文件树、搜索、编辑/实时预览）
├─ docs\screenshot.png    界面截图（README 配图，不进安装包）
├─ scripts\build-shell.mjs  重新构建桌面壳
├─ runtime\               核心逻辑（node\node.exe 与 pwsh\pwsh.exe 7.7.1 随包运行时）
│  ├─ paths.mjs config.mjs secrets.mjs llm.mjs sessions.mjs records.mjs
│  ├─ defaults.json      默认端口（8790）单一来源，服务端、桌面壳与 start.ps1 共用
│  ├─ tokens.mjs         统一 token 估算口径（上下文压缩与输出上限共用）
│  ├─ model-meta.mjs     模型能力推断（按模型 ID 给出上下文窗口、最大输出、输入模态与推理档位）
│  ├─ loop-limits.mjs    步骤不设上限与连续 60 步无进展软提醒（不硬停、不 return）
│  ├─ self-assets.mjs    程序自身资产保护范围（write_file/delete_file/终端命令弹窗确认与 selfModified 留痕）
│  ├─ domains.mjs         领域注册表与技能加载
│  ├─ knowledge.mjs       本地知识库检索（文件名与正文关键词加权打分，供设置预检索与 knowledge_search 共用）
│  ├─ tools.mjs           主助手 / 子助手工具与边界（文件 + 删除 + 终端 + computer + 网络 + tool_manager）
│  ├─ self-repair.mjs     自我修复 BUG 记录（data\bugs.json：登记诊断、根因、改动文件与验证结果）
│  ├─ lessons.mjs         经验教训持久化（data\经验教训.md：踩坑、被纠正后由助手自行追加，跨会话读取）
│  ├─ custom-tools.mjs    自定义工具存储与执行（data\tools\，含谁创建归谁的 owner/ownerLabel 归属隔离与同名共存）
│  ├─ cleanup.mjs         临时目录创建、轮次结束自动清理、启动遗留清理与手动清空 .tmp
│  ├─ scheduler.mjs       定时任务存储、调度计算、到点触发与执行记录（data\schedules.json）
│  ├─ automations.mjs     自动化任务存储、提示词拼接与执行记录（data\automations.json）
│  ├─ power.mjs           运行期间阻止 Windows 系统休眠（SetThreadExecutionState 常驻子进程）
│  ├─ failure-guard.mjs   同一工具/同一错误失败识别与连续 3 次停止守卫
│  ├─ env.mjs kill.mjs text-decode.mjs  子进程环境隔离、进程树终止与文本编码识别
│  ├─ terminal.mjs        PowerShell 7.7.1 终端执行器（随包运行时优先、超时终止、退出码/目录回传）
│  ├─ computer.mjs        电脑操控执行器（stdin JSON → pwsh -STA 脚本 → JSON 结果与截图 dataUrl）
│  ├─ computer.ps1        电脑操控 Windows 端实现（截屏、鼠标键盘输入、窗口、启动程序，UTF-8 无 BOM）
│  ├─ websearch.mjs       网络搜索（Bing 解析、百度回落）与网页正文抓取
│  ├─ attachments.mjs     任意格式附件解析、落盘（工作区\附件）、读取与白名单内联（图片/PDF/纯文本）
│  ├─ context.mjs          上下文 tokens 估算、压缩切割、交接摘要、上下文消息截取
│  ├─ manual-commands.mjs  输入框手动维护命令解析（压缩上下文 / 清理临时垃圾）
│  ├─ prompt.mjs          主助手与子领域提示词
│  ├─ subagent.mjs        子领域执行器与回执
│  ├─ domain-tools.mjs    领域专属工具子进程运行时（加载 domain.json tools、合并 schema、识别 writes 写文件工具与分发执行）
│  ├─ office-suite.mjs    纯 Node Office 文档引擎（ZIP/CRC32、保命名空间 XML、生成/读取 docx/xlsx/pptx、红头公文与 Office/WPS COM 转换脚本）
│  ├─ office-tools.mjs    全助手共享 Office 与日历工具集（10 个工具，注册进 createFileTools 供主/子助手直接调用）
│  ├─ visual-render.mjs   图表/海报 SVG 生成与 Edge/Chrome 无头浏览器 PNG 渲染器（纯本地）
│  ├─ domain-deliverables.mjs  12 个领域硬核交付成果生成器（红头公文/修订对照/透视/海报/试卷/还款/工资/营销/补丁/调研/计价）
│  ├─ adaptive-tools.mjs   自适应工具加载（核心常驻 + 任务预载 + load_tools 按需拉取，本地执行兜底）
│  ├─ expert-chat.mjs     领域专家直接对话（多轮历史续接 + 复用子助手工具循环，供左侧「领域专家」入口使用）
│  └─ agent-loop.mjs      主循环（派单嵌套、事件合并、用量统计）
├─ builtin\domains\       9 个一级大类专家目录（domain.json 含 subFields 与 tools 声明 + 专属技能 SKILL.md + preset.md 四段预设；有专属脚本工具的 office/tech 含 tools\run.mjs，共享规则在 runtime\prompt.mjs 的 SUB_SHARED_RULES）
├─ web\                   前端（index.html app.js md.js style.css 及图标底图）
├─ test\                  node --test 用例，以 test\*.test.mjs 为准（领域完整性、主从闭环与并行调度、终端与电脑操控、附件、权限与提权、网络搜索、自我进化工具、身份与执行规则、上下文压缩、自我清洁与回收站、工作循环与失败守卫、阻止休眠、定时任务、自动化任务、内置 Markdown 编辑器、多轮审核回归及新增回归）
├─ test-lib\              测试辅助模块（不放在 test\ 下，避免被 node --test 当成用例计数）
├─ data\                  配置、会话、子任务记录（运行时生成）
└─ README.md
```

## 环境变量

| 变量 | 作用 |
|---|---|
| `TY_PORT` | 端口，默认 8790 |
| `TY_DATA_DIR` | 数据目录：桌面端与网页版默认共用工程 `data\`，可用本变量覆盖；旧 Electron `userData\data` 仅作首次启动的迁移源 |
| `TY_WORKSPACE_DIR` | 工作区目录，优先于 `config.json` 的 `workspaceDir` |
| `TY_OPEN_BROWSER` | `0` 不自动开浏览器 |
| `TY_RECORDS_ENABLED` | `0` 关闭会话归档 |
| `TY_SECRETS_MEMORY_ONLY` | `1` 密钥只驻内存不写环境变量 |
| `TY_ASK_TIMEOUT_MS` | 提问卡等待用户作答的超时毫秒数，默认 300000（5 分钟），超时后按默认假设继续 |
| `TY_ROOT` / `TY_NODE` | 壳与启动脚本用：工程根、Node 路径 |

密钥存储：默认用 Windows DPAPI 加密存数据目录 `secrets.dat`（删除提供商会同步清理对应密钥）；可写入的环境变量名限定为 `TY_<KEY>_API_KEY` 以及 `HUOSAN_API_KEY`、`DEEPSEEK_API_KEY`、`TY_LOCAL_KEY` 等专用 API Key 名称，`NODE_OPTIONS`、`PATH`、`TY_PWSH` 等运行变量不会被写入。旧配置里的自定义 `apiKeyEnv` 会在启动时迁移到 `TY_<KEY>_API_KEY` 并搬迁加密存储中的旧值；旧备份导入兼容 `*_KEY` / `*_API_KEY` 形式的密钥变量名。提供商支持 openai / openai-responses / anthropic / gemini 协议。

## HTTP 接口

`GET /api/health`（启动探测最小字段）· `GET /api/status`（需鉴权，返回工作区、领域等运行状态）· `GET /api/protection` / `POST /api/protection/rollback`（程序文件保护状态与一键回滚）· `GET /api/domains` · `GET /api/config` · `PUT /api/config` · `GET /api/tools` · `DELETE /api/tools/:name` · `GET /api/bugs` · `GET /api/fs/browse` · `POST /api/fs/mkdir` · `DELETE /api/providers/:key` · `POST /api/llm/models` · `POST /api/llm/test` · `GET/POST /api/schedules` · `PUT/DELETE /api/schedules/:id` · `POST /api/schedules/:id/run`（立即执行）· `GET/POST /api/automations` · `PUT/DELETE /api/automations/:id` · `POST /api/secrets/export` / `POST /api/secrets/import`（口令加密备份导出/导入）· `POST /api/shutdown`（凭 `x-shutdown-token` 关闭服务）· `GET/POST/DELETE /api/sessions`（GET 列表、POST 新建单个、DELETE 删除全部并自动停止运行中会话） · `GET /api/sessions/:id` 返回会话消息与 `subagents`（子领域工作状态摘要，含任务内容，从子任务记录还原）· `GET /api/sessions/:id/subtasks/:taskId` 返回单个子领域分会话的完整任务、工具步骤、结论与交付文件（未落盘的运行中子任务返回实时状态）· `GET /api/sessions/:id/attachments/:file`（历史附件原样读取）· `POST /api/sessions/:id/chat`（SSE，`attachments:[{name,mime,dataUrl}]` 不限格式）· `POST /api/sessions/:id/answer` · `POST /api/sessions/:id/permission`（提权答复 `{requestId, allow, scope:'once'|'session'}`）· `POST /api/sessions/:id/stop`。

## 测试与构建

```powershell
cd D:\全领域智能助手
.\runtime\node\node.exe --test          # 全量回归测试：领域/调度/权限/终端与电脑操控/自动化/多轮审核修复
.\runtime\node\node.exe scripts\build-shell.mjs --donor "D:\中医经方学习版"   # 重建桌面壳（donor 可选，缺省自动探测）
iscc scripts\setup.iss                  # 用 Inno Setup 生成 dist\全领域智能助手-安装包-<版本>.exe
```

注意：`--donor` 指向的 Electron 壳目录仅作为运行时来源，构建产物覆盖 `desktop\全领域智能助手.exe`。当前版本 1.0.2（根目录与 `shell\package.json`、`scripts\setup.iss` 三处一致）。

## 许可

个人使用免费，禁止商用：个人可免费下载、安装、自用、学习、研究及为自用修改源码；不得用于商业目的、经营场所生产工具或对外收费服务，不得删除作者署名与本许可，未经作者书面同意不得公开再分发。完整条款见 [LICENSE](LICENSE)（Copyright (c) 2026 yeweiliang7063）。
