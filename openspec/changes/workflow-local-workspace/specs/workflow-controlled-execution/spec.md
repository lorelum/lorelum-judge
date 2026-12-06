## ADDED Requirements

### Requirement: 可观察的真实执行
执行 SHALL 在实际操作检查点提供类型化动作提出、授权决定、开始、结果、检查和终止通知，不从最终结果构造不存在的历史。

#### Scenario: 动作被拒绝
- **WHEN** 受控动作未通过授权
- **THEN** 系统报告拒绝且不执行该动作
