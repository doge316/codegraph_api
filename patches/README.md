# 补丁使用说明

## 本分支修复范围

本分支更新了 SDK 1.6.2 的 Windows/Linux x64、ARM64 累计补丁，并修复本项目 C++ `.hh` 筛选。
覆盖 Python 条件初始化及 helper fixture 的字符串模块来源、C# 显式泛型重载筛选、Java 旧式 `yield()` 调用与 `.hh` C++ 索引。

## 首次安装或更新补丁

使用 Node.js 24，在本项目根目录执行：

```sh
npm ci --include=dev
```

安装结束时会自动运行 `postinstall`，选择与当前 Node.js 平台和架构匹配的补丁。
支持 Windows/Linux 的 x64、ARM64；不需要手动选择补丁或安装其他平台的 SDK 包。
补丁对应 CodeGraph 1.6.2，请使用仓库中的锁文件，不单独升级 SDK。

看到类似输出，表示补丁应用成功：

```text
Applying patches...
@colbymchenry/codegraph-linux-x64@1.6.2 ✔
```

Windows 上包名会显示为 `codegraph-win32-x64` 或 `codegraph-win32-arm64`。
其他平台会显示没有补丁，不能视为已应用。

每次收到新版累计补丁，都重新执行 `npm ci --include=dev`，从干净依赖应用完整补丁。
该命令会重建 `node_modules/`，其中手动修改的内容会丢失。
不要在旧版补丁已经应用的依赖上直接叠加新版补丁。

## 手动应用

如果安装时禁用了脚本：

```sh
npm ci --include=dev --ignore-scripts
npm run patch:sdk
```

手动应用同样必须在项目根目录执行。`patch-package` 是开发依赖，安装时需要包含开发依赖。

## 启动

```sh
npm start
```

## 已有索引如何更新

首次采用这批 SDK 补丁或更新了解析逻辑时，对需要分析的每个项目：

1. 停止访问该项目的索引服务。
2. 将该项目根目录下的 `.codegraph/` 改名备份。
3. 使用原先的语言配置重新调用本服务的 `initialize`。
4. 重新获取符号 key，再执行查询。

注意备份的是被分析项目的索引目录。仅调用 `sync()` 不保证恢复旧索引中缺失的关系。
只更新本项目的实例化关系返回逻辑时，重启服务即可，不需要因此重建索引。
