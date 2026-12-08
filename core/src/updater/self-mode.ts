/**
 * 独立 updater 进程模式标记。
 * 必须作为 updater/index.ts 的第一条导入，在 jobs.ts 读取 GLEAN_SELF_UPDATE 之前
 * 强制关闭单容器自替换：哨兵式自替换只发生在主应用容器内，updater 始终走
 * 传统双容器内联替换（stop 旧容器 + start 新容器）。
 */
process.env.GLEAN_SELF_UPDATE = "0";