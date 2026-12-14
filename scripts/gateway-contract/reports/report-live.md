# 网关控制面契约校验报告（live）

- 目标：`http://127.0.0.1:18091`
- 时间：2026-12-14T18:21:28.479Z
- 汇总：PASS=15 SKIP=1 FAIL=0 TOTAL=16

| # | 检查项 | 结果 | 说明 |
|---|--------|------|------|
| 1 | OPTIONS 预检免鉴权 | PASS | status=200 body={"ok":true} |
| 2 | 公共端点免鉴权(/healthz /readyz /metrics) | PASS | healthz status=200；readyz status=200；metrics status=200 ctype-text=true |
| 3 | 无 token 拒绝且不泄露内部细节 | PASS | status=401；body={"ok":false,"error":"unauthorized"} |
| 4 | 有 token 放行 /llm/status | PASS | status=200 ok=true |
| 5 | GET /llm/status 形状 | PASS | 缺失=无 |
| 6 | GET /llm/gateway/health 形状 | PASS | 缺失=无 |
| 7 | GET /llm/gateway/stats 必需字段 | PASS | 缺失=无 共7项 |
| 8 | /llm/config 语义参数回环(0.92/0.04) | PASS | config status=200；echo minSim=0.92 margin=0.04；已恢复原始语义参数 |
| 9 | /llm/config compressAlgo(无字段→SKIP) | SKIP | 真机不支持 compressAlgo（用 localCompress/compressThresholdChars），跳过 |
| 10 | /llm/config lookupExpr 非法→ok:false | PASS | status=200 ok=false error=非法 lookupExpr（形如 -4,2） |
| 11 | /llm/config 非 POST→405 | PASS | status=405 |
| 12 | cache/probe 中文文本(URL 编码) | PASS | status=200 缺失=无 |
| 13 | cache/probe 无 text 不崩溃 | PASS | status=200 wouldHit=false |
| 14 | GET /llm/gateway/v1/models 形状 | PASS | status=200 object=list |
| 15 | GET /llm/state/list 形状 | PASS | status=200 ok=true |
| 16 | drain/resume 回环(恢复原值) | PASS | drain status=200 draining=true；resume status=200 draining=false |
