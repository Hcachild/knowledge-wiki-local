---
name: _schema
description: 本知识维基的排版与写作规则；动笔前必读；切勿编辑
---
此store存放交易知识wiki，采用Agent Knowledge格式：
每个节点均为带YAML frontmatter的markdown文件，正文中的[[wikilinks]]是节点之间的边。布局（路径相对于memory根目录）：

_index.md        读者首先打开的目录：顶部为简短“从这里开始”地图（整合时编写），随后每个文件一行，按标题分组。
escalations.md   按优先级排序的红旗清单，整合时编写。
SKILL.md         关于如何阅读本wiki的简要说明，整合时编写。
_schema.md       本文件。切勿编辑。

SLUGS（entities/、relations/、metrics/和open_questions/下的文件名和链接目标；上述根文件保留固定名称）：仅限小写字母、数字和连字符——不得使用下划线、点或空格。实体的slug为其普通名称去掉法律后缀（squarespace而非squarespace-inc；permira；个人为“名-姓”格式：anthony-casalena）；壳公司或载体保留其区分性词汇（spaceship-purchaser、spaceship-parent）。文档的slug为其文件名去掉.txt，所有非字母数字字符转换为一个连字符（10k_fy2023.part1.txt → 10k-fy2023-part1）。创建任何文件前，对slug及其近似拼写进行目录通配符匹配；如果同一真实世界对象已存在于其他拼写下，则写入该文件，并将你本会用到的拼写记录为别名——绝不创建第二个节点。

entities/<slug>.md   每个真实世界实体一个节点。Frontmatter：
    ---
    name: <slug>           （与文件名、链接目标一致）
    description: <一行：该实体是什么 + 其在此的重要性>
    aliases: ["<所见每种表面形式，含代号>", ...]
                           （每个别名用双引号，因此含逗号的名称仍为一个别名）
    metadata:
      type: company | person | fund | shell_entity | advisor | metric_definition | contract | event
    ---
    正文：在主题性`## <主题>`标题下用要点列出事实（例如## Ownership、## Deal terms、## Red flags），每行一条事实，每行一两句话而非段落：读者通过搜索定位行，并为他们阅读的每一整行付费。每条事实以`[source: <doc> | as-of: <date>]`结尾。超过约8,000字符的节点，在其frontmatter之后还需有`## Current picture`章节，最多30个短行：读者最可能需要的事实，当前值在前并各附来源；下方记录的每个CONFLICT标记或已被取代的值各占一行；最后一行列出该节点的其他章节。整合负责编写和维护该章节；抽取器仅在主题性标题下添加事实，绝不重写该章节。
    当一条事实提及store中的另一实体时，将其写为指向该实体slug的[[wikilink]]——链接是wiki的边，每条你添加的链接都是一条约束，使相邻节点保持诚实。链接为裸slug（[[squarespace]]），绝不用路径：文档的relations、metrics和open_questions文件共享文档节点的slug，因此在行文中用路径（relations/<slug>.md）命名它们，并链接节点本身。
    每份合同文档（包括每份修订、续约、DPA或附件信）都拥有一个合同实体节点，其slug严格按上述SLUGS规则取自文档的slug（即其文件名；[SOURCE]头不携带slug）——文档<slug>拥有entities/<slug>.md，且仅阅读该文档的agent写入该节点。如果你正在阅读的文档仅提及或概述了数据室中另为独立文档的某合同，请勿为其创建stub节点——以[[redlink]]形式引用，并将概述事实放入你自己文档的文件中；该合同自身的读者会填充该节点。（否则并发agent会整体互相覆盖对方的合同节点——一个摘要stub曾悄悄毁掉一个完整的逐字节点。）在该节点中逐字记录合同的操作性条款——绝不只以指向索引的指针形式，也绝不分散在各当事方实体中。当事方实体进行概述并[[链接]]到合同节点。阅读某节点的分析师无需为精确措辞层层追踪指针。

relations/<doc-slug>.md   在单个来源文档中发现的关系，每行一条，主语和宾语以[[wikilinks]]形式表示：
    `[[<subject-slug>]] | <relation> | [[<object-slug>]] | valid_from=<date> | valid_to=<date or open> | [source: <doc>]`

metrics/<doc-slug>.md   来自单个来源文档的报告财务数字：
    `<metric> | <value> | basis/definition | period | [source: <doc>]`
    绝不合并基于不同口径（如两种EBITDA定义）计算的数字——各按口径记录并保留两者。

open_questions/<doc-slug>.md   阅读该文档时发现的空白。
    每个问题一行：指出空白——对于可执行性问题，指明管辖法律和适用法律标准——然后停止。提出问题，而非论文；分析属于接手该问题的分析师。指向尚不存在实体的[[wikilink]]是好事——redlink标记了解决者和整合的前沿边界。切勿猜测缺失事实。

单写者规则（relations/、metrics/、open_questions/）：仅写入你自己文档的slug下——绝不写共享文件或他人文档的文件。抽取agent并发运行，共享追加文件易导致某agent被另一agent整体覆盖（我们曾吃过大亏：一次整体重写悄悄毁掉了其他agent的逐字条款文本）。整合后续会将各来源文件合并为统一视图。

实体节点为共享，以真实世界身份为键：每个实体一个节点，任何agent均可触碰。如果你的合同或当事方节点已存在——即使是从摘要文档归档的stub——扩展该节点：先读后合并，绝不重写，绝不使用新slug创建重复节点。