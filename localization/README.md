# 定位工具

提供测试分批、累计测试文件组装、测试到源函数映射、源码范围与依赖定位

## 接口调用说明

### 准备与配置

使用Python 3.11及以上版本、Node.js 24，在仓库根目录安装依赖并启动上游HTTP服务

```powershell
python -m pip install -e .
npm ci
npm start
```

将 `default.yaml` 的 `codegraph.base_url` 填为实际启动的上游HTTP地址，客户端和服务需要能够访问同一份工程文件及组装输出目录

数据集按 `数据集根目录/翻译对/仓库名/source_project`、`target_project` 存放，公测放在目标工程内的 `public_test` 或 `public_tests` 目录中，可位于子目录

支持 `C#_to_Java`、`C++_to_Python`、`Java_to_C#`、`Java_to_Python`、`Python_to_C++`、`Python_to_Java`、`Python_to_Rust`

### 共享配置

在仓库根目录的 `default.yaml` 中配置数据集、翻译对和上游服务

```yaml
dataset:
  path: D:/dataset
  source_lang: Java
  target_lang: Python
codegraph:
  base_url: http://127.0.0.1:3000
  timeout_seconds: 120
localization:
  plan_mode: static
  assembly_mode: static
```

主流程读取后，将配置直接传入 `Localization(config)`，实例绑定配置中的翻译对，地址、超时和执行模式按配置取值

### 功能调用

两项功能分别使用 `plan_mode` 和 `assembly_mode`，可独立选择以下模式

| 模式 | 分批 | 组装 | 模型失败处理 |
| --- | --- | --- | --- |
| `static` | 程序根据静态事实分批 | 程序生成累计文件 | 程序错误报错 |
| `hybrid` | 静态分批后由LLM复核 | 静态组装后由LLM复核 | 验收并使用静态基准 |
| `llm` | LLM根据用例清单和完整原文直接分批 | LLM根据累计用例和完整原文直接组装 | 记录失败并结束本次调用 |

纯LLM路径复用基础清单与原文，并进行通用程序校验。各路径的输出格式相同

独立调用时读取同一份 `default.yaml`，示例中的仓库名 `sample` 和源函数名 `run` 应替换为实际名称

```python
from localization import Localization
from localization.config import load_config

config = load_config("default.yaml")
locator = Localization(config)

# 接口1，获取每批新增测试用例
batches = locator.plan_tests("Java_to_Python", "sample", config["localization"]["plan_mode"])

# 组装，使用接口1结果生成各轮累计测试文件
rounds = locator.assemble_tests(
    batches,
    ["D:/dataset/Java_to_Python/sample/target_project/public_tests"],
    output_dir="D:/runs/sample_rounds",
)

# 接口2，按源函数三元key查找所属类和依赖
source = locator.extract_source("sample", [{"name": "run", "filePath": "App.java", "startLine": 3}])

# 映射，召回候选并由LLM核验，返回各批次源函数三元key
matches = locator.map_tests("sample", batches)
```

| 调用 | 输入 | 返回值 |
| --- | --- | --- |
| `plan_tests(translation_pair, repository_name, mode)` | 翻译对、仓库目录名、执行模式 | `{批次编号: 本批新增测试用例列表}` |
| `assemble_tests(batches, test_directories, *, output_dir=None)` | 接口1结果、一个或多个原公测目录、输出目录 | `{批次编号: 本轮累计测试文件绝对路径列表}` |
| `extract_source(repository_name, functions)` | 仓库目录名、源函数三元key列表 | 入口源码范围、项目内依赖范围、外部依赖记录 |
| `map_tests(repository_name, batches)` | 仓库名、接口1的批次字典 | `{批次编号: 已核验并去重的源函数三元key列表}` |

`plan_tests` 的批次可交给组装和映射。映射内部完成LLM核验，输出的非空列表可直接交给 `extract_source`，`name` 使用上游原名，`filePath` 相对于源工程，`startLine` 为原始定义起始行

```python
for batch_no, functions in matches.items():
    if functions:
        source = locator.extract_source("sample", functions)
```

同一 `locator` 按仓库复用原公测分析和源函数记录，调用 `plan_tests` 开始新的分析期。分批接口确定最终批次，组装与映射校验引用并沿用输入批次。复用前核对快照，原文件变化后重新规划或创建新的实例

本地检查脚本默认读取 `default.yaml`，结果保存到 `dev/localization/output`

```powershell
python -B dev/localization/check_interfaces.py plan --repo sample
python -B dev/localization/check_interfaces.py assemble --repo sample
python -B dev/localization/check_interfaces.py source --repo sample --function run App.java 3
python -B dev/localization/check_interfaces.py map --repo sample
```

启用LLM时，在仓库根目录 `.env` 配置模型

```dotenv
LLM_ENDPOINT=https://your-provider.example/v1/chat/completions
LLM_MODEL=your-model
LLM_API_KEY=your-key
LLM_TIMEOUT_SECONDS=120
LLM_TEMPERATURE=0
LLM_MAX_OUTPUT_TOKENS=2048
```

以上六项为必填，`LLM_THINKING` 可选。分批通过 `plan_tests` 的 `mode` 参数选择路径，示例读取 `localization.plan_mode`，组装读取独立的 `localization.assembly_mode` 配置

## 本地测试到源码映射

模型使用官方 [jina-code-embeddings-1.5b](https://huggingface.co/jinaai/jina-code-embeddings-1.5b)，版本固定为 `39aeb4fb9b60f930934c78ae5d749a46287c248a`，许可为 CC BY-NC 4.0

在项目虚拟环境安装依赖，使用NVIDIA GPU时先按 [PyTorch安装说明](https://pytorch.org/get-started/previous-versions/) 安装相应CUDA版本，本机部署使用如下命令

```powershell
uv pip install --python .venv/Scripts/python.exe torch==2.7.1 --index-url https://download.pytorch.org/whl/cu126
uv pip install --python .venv/Scripts/python.exe -e .
```

在 `default.yaml` 中配置模型目录，下载一次后从该路径加载

```yaml
mapping:
  model_path: D:/Models/jina-code-embeddings-1.5b
```

```powershell
.venv/Scripts/python.exe -B dev/localization/check_interfaces.py model-download
```

程序自动选择CUDA或CPU，CUDA采用FP16、CPU采用FP32，模型按实例复用。使用官方code2code检索提示，长代码按4096 Token窗口分块编码以适配8GB显存，相邻块重叠256 Token，同一源函数的分块按最高余弦相似度合并，召回前5个候选，源函数不足5个时使用全部候选

每个用例随后调用LLM核验，模型配置读取项目根目录 `.env`。输入为测试三元key、用例及辅助上下文、编号候选的三元key、限定名和函数原文。输出为候选编号列表或 `None`，允许选择多个业务入口。程序检查编号有效性、完整结束和重复项，将通过核验的编号转换为三元key并在批内去重

输出示例

```python
{
    1: [{"name": "add", "filePath": "App.java", "startLine": 2}],
    2: [],
}
```

候选及相似度、各用例的核验选择写入日志。无对应函数、模型调用失败或回复无效时记录原因，该用例贡献空列表，其他用例继续处理。整批无确认函数时返回空列表，调用方检查后再进行源码获取。测试上下文来自共享分析已识别的调用链、同文件辅助定义及文件上下文，其完整性受上游识别能力影响。运行期间源码或公测变化会报错，由调用方重新运行

权重存放在代码仓库外，项目内的 `models/` 已加入 `.gitignore`

```text
Localization.map_tests(repository_name, batches)
  │
  └─ mapping.map_tests(...)
       ├─ service._test_analysis(...) → finalize_batches(...)
       │    取得共享公测分析，校验批次并定位用例及辅助上下文
       ├─ service._source_analysis(...)
       │    取得共享源函数记录，每条含key、原文和原生节点
       ├─ JinaEmbeddings.encode(...)
       │    将用例上下文和源函数分别编码为向量
       ├─ rank_candidates(...) → verify_candidates(...)
       │    召回前5个候选，复用函数原文交给LLM核验，允许返回None
       └─ check_snapshot(...)
            核对公测和源码快照，返回各批次已核验并去重的源函数三元key
```

## 共享测试分析

`analyze_tests(test_directories, language, graph)` 接收一个或多个公测目录、目标语言和上游HTTP客户端，返回同一文件快照上的分析字典

| 输出项 | 内容 |
| --- | --- |
| `cases` | 由上游函数节点和测试标记识别的用例候选、位置及直接调用信息 |
| `units` | 上游已索引的函数和方法原文、行范围及测试候选标记 |
| `evidence` | 上游返回且能关联到已识别单元的直接调用边及原文 |
| `files` | 源码文件原文、编码及资源内容 |
| `snapshot`、`diagnostics` | 输入文件快照和解析诊断 |
| `loading_context` | 导入、函数范围之外的声明与初始化、加载阶段调用候选，保留原文位置供分批和组装共用 |

各路径复用上游识别的用例清单、位置和完整公测原文。静态及混合分批使用上游调用事实和程序约束，混合路径提交静态批次供模型复核。纯LLM路径由模型根据清单和原文直接生成完整批次

| 内部数据 | 统一结构 |
| --- | --- |
| 符号引用 | `{name, filePath, startLine}`，测试路径相对于目标工程，源码路径相对于源工程，调用上游时按索引根目录转换 |
| 代码范围 | `{filePath, startLine, endLine, startByte, endByte}`，行号从1开始且包含结束行，字节范围为原文件编码下的左闭右开区间 |
| 原始文件 | `{相对路径: {source, encoding, sha256, role}}`，资源文件使用content保存原始字节的Base64 |
| 生成文件 | `{相对路径: 完整源码字符串}` |
| 源函数记录 | `{key: 三元key, source: 原文, node: 上游原生节点}` |
| 快照 | `{root: 绝对根目录, roots: 相对目录列表, files: 相对路径到SHA-256的字典}` |
| 编码结果 | `{vectors: 向量张量, owners: 对应输入记录的下标列表}` |

用例key定位原始定义，unit给出包含装饰器的裁剪范围。生成文件按所属类型、用例名、原文及出现次数关联原用例。约束字典保存规则，原始分析、快照及上游客户端作为程序参数传递

## 接口1：测试分批

输出示例

```python
{
    1: [{"filePath": "public_tests/test_service.py", "name": "test_basic", "startLine": 4}],
    2: [{"filePath": "public_tests/test_service.py", "name": "test_combined", "startLine": 8}],
}
```

路径相对于 `target_project`，批次从1连续编号，每批非空，每个用例只出现一次

```text
Localization.plan_tests(..., mode)
  ├─ _project(...) → _test_analysis(...)
  │    读取原公测，复用基础用例清单、位置和原文快照
  └─ test_plan.plan_tests(analysis, mode)
       ├─ static
       │    static_analysis(...) → validate_batches(...)
       ├─ hybrid
       │    static_analysis(...) → llm_review(...) → validate_batches(...)
       │    模型调用或结果无效时使用静态基准
       └─ llm
            llm_plan(...) → _check_batches(...)
            模型根据用例清单、语言和完整原文直接分批
            校验覆盖、重复和编号，失败时记录原因并报错
```

静态及混合路径校验程序确认的先后、同批及加载约束。纯LLM路径的程序校验覆盖用例身份、完整性、重复和编号，分批决策由模型根据原文完成

## 组装：累计测试文件

返回示例

```python
{
    1: ["D:/runs/sample_rounds/round_001/target_project/public_tests/test_service.py"],
    2: ["D:/runs/sample_rounds/round_002/target_project/public_tests/test_service.py"],
}
```

静态及混合组装按累计用例选择上游节点范围，辅助函数和节点范围以外的文件上下文保守保留，原文位置用于屏蔽未来用例。Python方法占位使用pass维持类结构，其他语言按整行留空

静态及混合分批通过节点范围、测试调用和加载要求确定必要合批，资源在组装时按原字节复制

静态及混合分批整理上游函数范围之外的加载上下文，Python使用标准库tokenize取得逻辑行，并检查辅助函数的默认实参和装饰器，其他语言保守检查函数外的调用。遇到无法确认影响范围的加载副作用时，保留原执行顺序并将当前计划合为一批，分批结果交给组装和映射共同使用

静态及混合组装可从Python简单单行 `from ... import A, B` 删去仅由未来用例使用的绑定，同时保留至少一个原绑定以维持模块加载。纯LLM组装还可延后整个未来用例专属的导入、初始化和文件。保留代码仍引用的绑定必须存在，保留文件的编译指令及复杂导入保持原文

静态及混合分批发现需要保留的非标准库导入仅在后批首次使用时，提前合并其首次使用批次，避免加载空测试文件时先导入尚未准备的功能。标准库导入按现有运行环境提供，不据此合批

fixture注入、动态数据流和复杂初始化的完整关联仍需结合原文复核，复杂框架发现与运行条件需要实际测试确认

```text
Localization.assemble_tests(...)
  ├─ 取得共享analysis，读取assembly_mode
  └─ assembly.assemble_tests(..., mode)
       ├─ finalize_batches(...)
       │    校验输入批次和用例引用
       ├─ 逐批累计
       │    ├─ prepare_round(..., mode)
       │    │    static / hybrid生成静态文件及复核证据
       │    │    llm准备累计用例、上轮文件和完整原文
       │    ├─ llm_assemble(..., mode)
       │    │    static使用静态文件，hybrid复核静态文件，llm直接生成文件
       │    └─ validate_and_write(..., mode)
       │         统一校验并写入暂存目录
       │         hybrid校验失败时验收静态回退，llm失败时报错
       └─ check_snapshot(...) → os.rename(...)
            完成全部轮次后发布，返回累计测试文件路径
```

| 小接口 | 输入 | 输出 |
| --- | --- | --- |
| `prepare_round` | 批次字典、当前轮次、上一轮实际文件、共享分析、执行模式 | static／hybrid返回 `{static_files, context, constraints}`，llm返回 `{context, constraints}` |
| `llm_assemble` | 本轮stage、共享分析、执行模式 | `{相对路径: 完整源码}` |
| `validate_and_write` | stage、候选文件、共享分析、上游客户端、暂存目录、执行模式 | 本轮累计测试文件路径列表 |

混合模型获得静态文件、上轮文件、新增用例、原文、结构化证据和静态约束。纯LLM模型获得累计用例、上轮文件、完整原文及通用输出约定，直接选择必要辅助代码、导入和初始化

各路径校验累计用例、测试正文、原始文件范围、原有辅助定义保真、导入绑定与代码顺序。静态及混合路径还校验程序确定的必要辅助定义和加载上下文，纯LLM路径的这些选择交由模型完成

分批接口统一确定最终批次。静态及混合组装遇到无法安全处理的批次时报告原因，纯LLM组装失败或校验不通过时结束本次调用。全部轮次验收后统一发布产物

上游未索引的语法问题、动态导入及框架运行语义仍需要真实环境验证

`test_directories` 使用绝对路径，可传单个目录或彼此独立的目录列表，批次须覆盖这些目录的全部用例

`output_dir` 须为尚未存在的绝对路径，与原公测目录相互独立，省略时生成临时输出目录，由调用方使用完后清理

返回列表包含本轮累计用例所在文件，辅助文件与资源位于同轮目录，运行时将该轮公测目录覆盖到目标工程副本，使用配套业务实现、构建配置和依赖执行测试

## 接口2：源码范围与依赖

返回示例

```python
{
    "entry_units": [
        {"filePath": "Service.java", "name": "Service", "startLine": 1, "endLine": 20},
    ],
    "dependencies": {
        "project": [
            {"filePath": "Repository.java", "name": "Repository", "startLine": 1, "endLine": 12},
        ],
        "external": [],
    },
}
```

`entry_units` 为入口所属类或独立函数的原始行号范围，`dependencies.project` 为经引用核验的项目内依赖单元及导入上下文，`dependencies.external` 为按导入语句及项目文件名整理的外部依赖候选。复杂导入归属与未解析引用写入日志

路径相对于 `source_project`，行号从1开始且包含结束行，跨文件实现及必要导入可能对应多个片段，调用方按范围读取原文

三元key按名称、文件和开始行精确定位。参数错误、入口缺失、歧义及预期提取失败会记录原因并返回 `{}`，调用方须检查空结果

```text
Localization.extract_source(...)
  └─ source_extract.extract_source(...)
       ├─ service._source_analysis(...)
       │    取得当前快照的共享源函数记录
       ├─ 匹配入口 → graph.location(...) / graph.content(...)
       │    取得所属类与合并源码，归并同类入口
       ├─ graph.callees(...) / graph.call("getDependencies", ...)
       │    查询调用、类依赖和文件候选，按当前单元的实际引用筛选后递归
       └─ source_ranges(...) → checked_file(...)
            核对原文，整理源码单元及跨文件片段的原始行号范围
```

本地通过上游HTTP读取节点、所属类、源码及直接依赖，普通源码单元使用节点坐标，C# partial和C++类外实现按getContent合并原文恢复各片段位置。候选文件中的定义只有获得当前源码单元的引用证据才继续提取，注释、字符串和抽象方法声明不作为调用证据。依赖完整性取决于上游索引覆盖，合并片段无法唯一定位时记录失败并返回空字典

## 功能检查

```powershell
python -B -m pytest -q
```

当前检查位于 `dev/localization/tests/upstream`，覆盖七个翻译对、分批与组装的三种路径和独立选择、混合回退与纯LLM失败、源码依赖以及本地解析禁用。历史细粒度解析测试保留在 `dev/localization/tests/current`，其依赖的本地分析规则已撤下，本次默认检查采用上游版本的能力边界

## 文件结构

```text
localization/
├─ README.md              使用说明、输入输出和主流程
├─ __init__.py            导出 Localization
├─ api.py                 四项功能入口、仓库上下文与共享分析、模型实例管理
├─ config.py              配置读取、三种执行模式校验、语言与项目路径规则
├─ codegraph.py           上游HTTP调用、符号key与路径转换、请求内缓存
├─ file_context.py        原文件读取、编码、资源记录、文件快照与完整原文视图
├─ test_analysis.py       测试识别、代码范围、调用关联与共享分析结果
├─ test_plan.py           分批三路分发、静态分批、LLM复核与直接分批、批次校验
├─ assembly.py            组装三路分发、静态生成、LLM复核与直接组装、校验发布
├─ source_extract.py      共享源函数记录、入口匹配、依赖遍历与源码范围输出
├─ mapping.py             Jina编码与召回、LLM核验及批次源函数汇总
└─ llm.py                 通用模型配置、HTTP调用与完整JSON回复检查
```

测试分批、组装和映射复用 `test_analysis.py` 的分析结果，四项功能共用 `file_context.py` 的原文快照

上游查询统一通过 `codegraph.py`，业务提示词与结果校验放在各功能文件中

`dev/localization/compat.py` 为开发检查提供记录转换和 `UpstreamTests` 适配入口
