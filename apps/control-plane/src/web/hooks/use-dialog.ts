import { useState } from "react";

/**
 * 针对某个对象打开的对话框。关闭时保留 target，退出动画期间内容不变；
 * 弹窗内容在动画结束后卸载，下次打开时表单会重新初始化。
 */
export function useDialog<T>() {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<T | null>(null);
  return {
    open,
    target,
    show(next: T) {
      setTarget(next);
      setOpen(true);
    },
    onOpenChange: setOpen,
  };
}
