## Todo

- [ ] 语音消息转写（优先 QQ asr_refer_text，再回退外部 STT）
- [ ] --mode rpc-ui 交互式工具支持（ask / confirm / select / 计划审批，配合 QQ Inline Keyboard 或文本回复降级）
- [ ] 原生 OMP slash 命令发现与 /skill: 转发、/btw 侧问、/goal、/loop、/export

## Doing

## Done

- [x] 入站/出站图片与文件附件（QQ CDN 带鉴权下载、本地分片上传 COS）
- [x] 群全量消息本地滑动窗口缓存（带发言人、增量游标注入与 `ref_msg_idx` 引用溯源）
