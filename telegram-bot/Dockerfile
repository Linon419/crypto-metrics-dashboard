FROM node:22.23.4-alpine

WORKDIR /app

# 复制 package.json 和 package-lock.json
COPY package*.json ./

# 安装依赖
RUN npm ci --omit=dev

# 复制源码
COPY . .

# 创建数据目录
RUN mkdir -p /app/data

# 设置时区
ENV TZ=Asia/Shanghai

# 启动应用（直接运行 node 以便信号直达进程触发优雅退出）
CMD ["node", "bot.js"]
