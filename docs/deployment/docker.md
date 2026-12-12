# Docker 部署

准备支持目标 CPU 的 Docker Engine 和 Compose。首次配置时，从 `.env.example` 创建 `.env`，设定至少 24 字符的随机 `ADMIN_TOKEN` 并选择 `ADAPTER`。运行 `docker compose up --build -d`，通过宿主机的回环端口 3180 访问控制台。查看日志用 `docker compose logs -f agent`，关闭用 `docker compose down`。 [控制台](http://127.0.0.1:3180)

Compose 定义的是 Agent 容器。从容器连接其他 Minecraft 服务时，配置容器可达的内网地址或服务名。Fabric 委托桥的两端通过同一个网络命名空间的回环地址通信。需要启用游戏内委托、补货或庇护所时，按[原生部署手册](production.md)将 Minecraft 与 Agent 运行在同一主机的同一个网络命名空间。

默认只向宿主机回环地址映射管理端口。Dockerfile 使用 Node 的非 root 用户，`agent-data` 卷保存数据库和 Microsoft 登录缓存。首次 Microsoft 设备登录可在附着容器终端完成。备份前先停止 Agent，并限制数据卷备份及 `.env` 的访问权限。
