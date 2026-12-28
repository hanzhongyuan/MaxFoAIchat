# 中文静态词向量对照

使用项目的 Node.js 24，在仓库根目录运行。脚本只依赖 Node 内置模块和仓库已有的词向量读取器。所有数据和测量结果写在已被 Git 忽略的 `artifacts/vector-source/`，不修改宿主默认选项，不随应用打包。

1. 使用 `node --test scripts/scenarios/vector-source/slice.test.mjs` 离线检查分块、截断、规范化去重、数值和编码。
2. 仅在本地还没有子集时运行 `node --use-system-ca scripts/scenarios/vector-source/download.mjs --fetch`。它只读取公开数据，不发送查询，不使用凭据，不执行下载内容。已有模型或来源记录时拒绝覆盖。
3. 运行 `node --expose-gc scripts/scenarios/vector-source/check.mjs` 离线复核。脚本只在当前进程设置 `MAXFO_VECTORS_FILE`，调用宿主加载并核对词数、维度、文件哈希和实际编码结果。每次运行更新 `check.json`。

## 来源与筛选

优先读取 fastText 的 [Wikipedia 中文词向量](https://fasttext.cc/docs/en/pretrained-vectors.html)，取 [wiki.zh.vec](https://dl.fbaipublicfiles.com/fasttext/vectors-wiki/wiki.zh.vec) 的频序前 20,000 项。只有读取失败且尚有流量预算时，才尝试 [Common Crawl 与 Wikipedia 版](https://fasttext.cc/docs/en/crawl-vectors.html) 的 [压缩文本](https://dl.fbaipublicfiles.com/fasttext/vectors-crawl/cc.zh.300.vec.gz)。两次尝试共用 71 MiB 的响应体预算，流式读取至完整行后停止。压缩版仅检查解压出的文本前缀，无法核验整包校验和。不同来源或摘要变化均应作为独立实验。

词向量由 fastText 团队按 [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/) 发布。本地改动包括截取高频前缀、清除行末空白、按宿主的 NFKC 小写键保留最先出现的词形、剔除不适用词条、改写词数行。未重新训练或改写数字。筛选后最多 64 MiB。来源、许可、响应标识、裁切计数和 SHA-256 保存在 [source.json](../../../artifacts/vector-source/source.json)。若另行分发裁切表，应保留署名、来源、修改说明与相同许可。

## 本轮复核

本机读取 wiki.zh.vec，HTTP 206，原表 332,647 词、300 维，Last-Modified 为 2019-01-18。前 20,000 项中去重 25 项、剔除不兼容词形 4 项，得到 19,971 词，50,854,557 字节。以下摘要由本机计算，用于比较复跑输入。

| 内容 | SHA-256 |
|---|---|
| 原始前缀，含首行和末项换行 | `29cf825606aaf36ec301a2e5d2f4a1ec1673d777c04196ef0b99df601c9c4178` |
| 筛选后的 model.vec | `d213be24330c2b15d4a17af4aad887422b271014f3958ef72b8d6a96741c8d44` |

Windows x64、Node v24.19.0、ICU 78.3 的一次[实测](../../../artifacts/vector-source/check.json)中，宿主加载约 2.38 秒，独立进程到首次查询为止的峰值 RSS 约 334 MiB。首次查询后分四轮主动回收，RSS 比加载前多约 63 MiB，其中 ArrayBuffer 增量约 22.85 MiB。峰值包括 Node 进程本身，回收后的数字受运行环境影响。

30 个手选普通中文词中，21 个整词命中，另外 9 个通过部分词或单字得到向量，包括“发票”“报销”“验证码”。6 个短句都返回单位向量。此文本表只支持词表查找与宿主的拆分、均值聚合，不包含二进制模型的未登录词推断能力。上述检查只验证能否编码，检索质量需用相同问题和证据独立评分。
