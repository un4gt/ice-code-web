<p align="center">
  <img src="./apps/web/public/icon-192x192.png" width="80" height="80" alt="ICE Code Web" />
</p>

<h1 align="center">ICE Code Web</h1>

ICE Code Web 是 [ICE Code](https://github.com/un4gt/ice-code) 的浏览器客户端。连接运行 ICE Code 的电脑后，可以在浏览器中继续会话、审批操作和查看代码差异。

[下载 ICE Code](https://ice-code.dev/download/) · [安装指南](https://ice-code.dev/docs/install/) · [Web 使用指南](https://ice-code.dev/docs/web/)

## 连接电脑

在电脑上启动 ICE Code Desktop 或 ICE Code Server，创建配对链接，再用需要连接的浏览器打开。配对链接含有访问凭据，请勿公开分享。

## 从源码构建

在仓库根目录运行以下命令。

```sh
bun install --frozen-lockfile
bun run build
```

静态文件输出到 `apps/web/dist`。构建版本默认取自 Web 包，打包时可用 `APP_VERSION` 覆盖。使用 `VITE_RELEASE_CHANNEL=nightly` 可在连接服务器之前显示 Nightly 标识。独立托管的配置见 [环境变量示例](./.env.example)。

## 来源与许可

本项目基于 [T3 Code](https://github.com/pingdotgg/t3code) 开发，保留了原项目的 [MIT 许可与版权声明](./LICENSE)。依赖和素材的许可信息可在应用的「设置 → 关于」中查看。
