# deploy

`node --test` 跑自检。

`compareStrategies` 对比两种发布方式：原地替换（停旧起新）省资源，但切换期间那批实例不可用；并行部署（新旧同时跑、流量切换）平滑，但要求两版本能共存且占双份资源。返回按「不可用时长 → 资源占用」排序的两行，`unavailableMs` 与 `extraResourceInstanceMs` 各算一次。
