/**
 * 进行中生成的中断控制器（按会话索引；切走再切回仍可停止）。
 *
 * 提到独立模块供 ChatView 与定时任务执行器（B-24）共用：
 * 定时任务的后台轮次也登记到同一张表，用户在会话页点「停止」/ Esc 即可中断。
 */
export const abortControllers = new Map<string, AbortController>()
