// server/models/index.js
'use strict';

const fs = require('fs');
const path = require('path');
const Sequelize = require('sequelize');
const process = require('process'); // 确保 process 被正确引用
const { installSqlitePragmas } = require('../utils/sqlitePragmas');
const basename = path.basename(__filename);
const env = process.env.NODE_ENV || 'development';
let config = { ...require(__dirname + '/../config/config.json')[env] }; // 浅拷贝避免原地污染全局缓存
const db = {};
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

// --- 【重要修改点开始】 ---
// 如果 DB_STORAGE 环境变量已设置，则用它覆盖 config 中的 storage 路径（支持所有环境）
if (process.env.DB_STORAGE) {
  const rawStorage = process.env.DB_STORAGE.trim();
  // 内存库 (:memory:) 原样保留，相对路径统一相对于仓库根目录解析，避免从 server/ 启动连错库
  config.storage = rawStorage === ':memory:' || path.isAbsolute(rawStorage)
    ? rawStorage
    : path.resolve(PROJECT_ROOT, rawStorage);
  console.log(`[Sequelize] ${env}环境检测到 DB_STORAGE 环境变量: ${config.storage}`);
} else if (env === 'production' && config.storage === './database.sqlite') {
  config.storage = "/data/db/database.sqlite";
  console.warn(`[Sequelize] 警告: 生产环境未使用 DB_STORAGE 环境变量，config.storage 默认为: ${config.storage}。推荐设置 DB_STORAGE。`);
} else if (config.storage && config.storage !== ':memory:' && !path.isAbsolute(config.storage)) {
  config.storage = path.resolve(PROJECT_ROOT, config.storage);
}
console.log(`[Sequelize] 最终使用的数据库配置 (${env}):`, JSON.stringify(config, null, 2));
// --- 【重要修改点结束】 ---

let sequelize;
if (config.use_env_variable) {
  sequelize = new Sequelize(process.env[config.use_env_variable], config);
} else {
  // 对于 SQLite, config.storage 是最重要的
  sequelize = new Sequelize(config.database, config.username, config.password, config);
}

// SQLite 默认的 delete 日志模式下读写互斥，K线实时写入会阻塞图表查询。
// 改用 WAL 让读写并发，并给每条连接设置 busy_timeout。
if (config.dialect === 'sqlite') {
  installSqlitePragmas(sequelize, { storage: config.storage });
}

fs
  .readdirSync(__dirname)
  .filter(file => {
    return (
      file.indexOf('.') !== 0 &&
      file !== basename &&
      file.slice(-3) === '.js' &&
      file.indexOf('.test.js') === -1
    );
  })
  .forEach(file => {
    const model = require(path.join(__dirname, file))(sequelize, Sequelize.DataTypes);
    db[model.name] = model;
  });

Object.keys(db).forEach(modelName => {
  if (db[modelName].associate) {
    db[modelName].associate(db);
  }
});

db.sequelize = sequelize;
db.Sequelize = Sequelize;

console.log("[models/index.js] Exporting db object keys:", db ? Object.keys(db) : 'db is null/undefined');
console.log("[models/index.js] db.sequelize is:", typeof db.sequelize, db.sequelize ? 'defined' : 'undefined');

module.exports = db;