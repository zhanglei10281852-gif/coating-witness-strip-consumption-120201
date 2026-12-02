# 镀层测头的饱和拆量与样片实耗

合成读数，量界闭合，条位置左闭右开。切段 cut 定义于实体条坐标，传感局部坐标由 mounts 定义。low 上界 6，sat 报告真实值大于等于 6。有损 cutActual 与 move、take 独立。 X 与 Y 有各自的谱段和实体切段要求。archive 指定原样保留段，不能用断成小块的等长碎片抵充。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
