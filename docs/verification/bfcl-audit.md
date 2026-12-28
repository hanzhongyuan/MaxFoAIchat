# BFCL V4 Multiple 首轮复核

**保留首轮 7/8（87.5%）。** [原始汇总](../../artifacts/evals/bfcl-44okQV/summary.json)中唯一失分的是第 8 题 `multiple_7`。答题者选择的函数与官方唯一目标不同，原题同时包含两项任务，存在选择歧义。未发现框架改写调用、本地裁判误判或前七题误报。

## 第 8 题为什么失分

- **题目与标签。** [原题及候选函数](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/BFCL_v4_multiple.json#L8)同时问华盛顿州近十年鹿群增长和鹿对林地的影响。两个函数各覆盖一项。[官方答案](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_multiple.json#L8)只接受 `wildlife_population.assess_growth`，可用参数为 `species="deer", location="Washington state", duration=10`。
- **作答与执行。** [首轮请求](../../artifacts/evals/bfcl-44okQV/requests/0008-01.json)展示了两个候选，要求只调用一次。[首轮答复](../../artifacts/evals/bfcl-44okQV/answers/0008-01.json)已选 `ecological_impact_analyze`，传入 `species="deer", ecosystem="woodland", location="Washington state", timeframe=10`。[第二轮请求](../../artifacts/evals/bfcl-44okQV/requests/0008-02.json)与[执行记录](../../artifacts/evals/bfcl-44okQV/results/0008.json)保留了同一调用和成功的模拟回执。参数符合所选函数，调用只覆盖了林地影响。
- **判分。** [Multiple 类别说明](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/README.md)要求多选一。[官方 AST 裁判](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py)的 `multiple_function_checker` 先核对调用数，再按答案中的函数查定义。`simple_function_checker` 先核对函数名，才检查参数。即使还原点号，两个函数名也不同。[本地裁判](../../scripts/evals/bfcl/index.ts)给出 `wrong_function` 符合这条规则。回执只证明已记录调用。

## 前七题逐项核对

下表按官方原名列出[首轮答复](../../artifacts/evals/bfcl-44okQV/answers)中的调用。七题各调用一次，必填参数、类型、值和有序数组均匹配[固定版答案第 1 至 7 行](https://github.com/ShishirPatil/gorilla/blob/6ea57973c7a6097fd7c5915698c54c17c5b1b6c8/berkeley-function-call-leaderboard/bfcl_eval/data/possible_answer/BFCL_v4_multiple.json#L1-L7)，省略项均有空字符串标记。

| 原始 ID | 调用 | 复核要点 |
| --- | --- | --- |
| `multiple_0` | `triangle_properties.get(side1=5, side2=4, side3=3)` | 三个可选开关均允许省略 |
| `multiple_1` | `math.triangle_area_heron(side1=3, side2=4, side3=5)` | 三边顺序一致 |
| `multiple_2` | `country_info.capital(country="Brazil")` | 首都函数及国家匹配 |
| `multiple_3` | `EuclideanDistance.calculate(pointA=[3,4], pointB=[1,2])` | 两点次序一致，允许省略 `rounding` |
| `multiple_4` | `kinematics.calculate_displacement(initial_speed=20, acceleration=10, time=5)` | 允许省略 `rounding` |
| `multiple_5` | `weather.get_by_coordinates_date(coordinates=[46.603354,1.8883340], date="2019-12-13")` | 元组按列表比对，尾零不影响数值 |
| `multiple_6` | `capacitance_calculator.calculate(A=10, d=0.01, K=1.0)` | 原答 `1.0`，轨迹为 `1`，官方 Python 分支允许整数转浮点数 |

## 复核范围与建议

逐条比对了官方提交 `6ea57973c7a6097fd7c5915698c54c17c5b1b6c8` 的前 8 组题目和答案与本地缓存。两份缓存各 200 条，字节数和 SHA-256 均符合[锁定值](../../scripts/evals/bfcl/source.ts)。核对了 16 份请求、16 份答复、8 份结果及汇总。20 个候选函数按[适配规则](../../scripts/evals/bfcl/README.md)转为 JSON Schema，点号转下划线后无重名。宿主额外展示的 `find_tool` 未被调用，8 份模拟回执均与各自最终答复一致。

这次只读核对现有文件和官方源码，未调用外部模型、运行官方 Python 评分器或覆盖首轮成绩。[文件队列](../../scripts/evals/queue.ts)和[执行器](../../scripts/evals/engine.ts)可定位答复中的选择，无法独立证明答题者身份或推断其选择理由。该样本只衡量这 8 次模拟调用，不能代表真实工具执行效果、整组 200 题或官方榜单成绩。

**建议保留原题、唯一标签和零分。** 将第 8 题单列为双意图争议样本。产品侧另建独立用例，验证允许多次调用时能否覆盖两个目标，限一次时能否先澄清优先级。该用例单独报告，不回填首轮成绩。
