// 仅将旧记录和业务函数返回的系统说明换成界面用语。
// 不用于文件名、用户正文、引文、提问、发送清单正文、判题或导出。
export function studyNotice(message: string): string {
  return message
    .replaceAll('来源版本已变化', '这份资料更新过，这里是旧版原文')
    .replaceAll('旧答快照', '当时保存的引文')
    .replaceAll('来源已修订且旧版未保留全文，显示保存时的原文快照，不会误跳新版（含同名新版）。',
      '资料已更新，旧版没有保留全文。这里只显示当时保存的原文，不会打开同名新版。')
    .replaceAll('保存时的原文快照', '当时保存的原文')
    .replaceAll('原文快照', '保存的原文')
    .replaceAll('原问冻结来源', '提问时的资料')
    .replaceAll('旧版引用缺少版本锚点', '旧版引用没有记录原文版本')
    .replaceAll('原修订', '原版本')
    .replaceAll('已修订', '已更新')
    .replaceAll('修订版本', '版本')
    .replaceAll('修订', '版本')
    .replaceAll('锚点', '位置')
    .replaceAll('快照', '留存内容')
    .replaceAll('冻结', '保存')
    .replaceAll('核验', '核对')
    .replaceAll('受控重算', '重新计算')
    .replaceAll('受控计算', '按原数据算出')
    .replaceAll('受控算式', '算式')
    .replaceAll('受控变式', '新题')
    .replaceAll('受控交互练习', '交互练习')
    .replaceAll('受控练习', '练习')
    .replaceAll('预制演示', '示例')
    .replaceAll('本册', '这个学习本')
    .replaceAll('凭据', '登录信息')
    .replaceAll('换一道验证', '换一道再试')
    .replaceAll('指定薄弱段', '错过的内容');
}

export function ratioText(value: string): string {
  return value.replaceAll('分母为 0，条件未定义', '分母是 0，算不出来')
    .replaceAll('条件未定义', '分母是 0，算不出来');
}
