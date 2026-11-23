#!/usr/bin/env node

// Telegram Bot 启动脚本 - 确保从正确的目录运行并加载环境变量
const path = require('path');
const { spawn } = require('child_process');

// 确保环境变量从根目录加载，再由 telegram-bot/.env 补齐
require('dotenv').config({ path: path.join(__dirname, '.env') });
require('dotenv').config({ path: path.join(__dirname, 'telegram-bot', '.env') });

// 检查关键环境变量
if (!process.env.TELEGRAM_BOT_TOKEN) {
  console.error('❌ TELEGRAM_BOT_TOKEN 环境变量未设置！');
  console.log('请检查根目录的 .env 文件是否包含正确的 Bot Token');
  process.exit(1);
}

console.log('✅ 环境变量加载成功');
console.log('🤖 启动Telegram机器人...');

// 启动机器人进程（固定 cwd 为 telegram-bot 目录，保证相对路径与容器一致）
const botProcess = spawn(process.execPath, ['bot.js'], {
  stdio: 'inherit',
  env: { ...process.env }, // 传递所有环境变量
  cwd: path.join(__dirname, 'telegram-bot')
});

botProcess.on('error', (error) => {
  console.error('❌ 机器人启动失败:', error);
  process.exit(1);
});

botProcess.on('exit', (code, signal) => {
  console.log(`机器人进程退出，代码: ${code ?? signal}`);
  process.exit(typeof code === 'number' ? code : 1);
});

// 优雅关闭处理
process.on('SIGINT', () => {
  console.log('\n🛑 收到中断信号，正在关闭机器人...');
  botProcess.kill('SIGINT');
});

process.on('SIGTERM', () => {
  console.log('\n🛑 收到终止信号，正在关闭机器人...');
  botProcess.kill('SIGTERM');
});