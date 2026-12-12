# 结构化抽取（structure）

从入选资料中抽取结构化字段，供事件聚簇与检索使用。

输出 JSON：
```
{
  "category": "macro | market | industry | company",
  "topicTags": ["semiconductor","central_bank", ...],
  "entities": [{"type":"company","id":"nvidia"},{"type":"industry","id":"semi"},{"type":"asset","name":"纳斯达克"}],
  "facts": ["可核实的事实句 1","可核实的事实句 2"],
  "marketImpact": 0.0~1.0,
  "region": "中国|美国|欧洲|全球",
  "assetMentions": ["黄金","上证指数","NVDA"]
}
```

规则：
- 实体只能从已知公司/行业清单中选择，未列出的不强行归类。
- 资产名称使用标准中文（黄金、原油、上证指数、纳斯达克、USD/CNY 等）。
- marketImpact 反映对资产价格的潜在影响强度，0–1。
