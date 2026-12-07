import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { useIsMobile } from "@/hooks/use-mobile";
import { m } from "@/paraglide/messages.js";

/** 桌面端显示为 Dialog，移动端显示为 Drawer */
export function ResponsiveDialog({
  open,
  onOpenChange,
  onOpenChangeComplete,
  title,
  description,
  children,
  footer,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 打开或关闭的动画结束后调用；需要重置的状态放在这里，避免关闭动画中内容跳变 */
  onOpenChangeComplete?: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  const isMobile = useIsMobile();
  if (isMobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{title}</DrawerTitle>
            {description && <DrawerDescription>{description}</DrawerDescription>}
          </DrawerHeader>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 px-4 pt-4">{children}</div>
          {footer && <DrawerFooter className="flex-row justify-end">{footer}</DrawerFooter>}
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-4">{children}</div>
        {footer && <DialogFooter>{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}

/** 放在表单末尾的弹窗底栏，让提交按钮留在 <form> 内；按钮靠右排列 */
export function ResponsiveDialogFooter({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  if (isMobile) return <DrawerFooter className="-mx-4 flex-row justify-end pt-3">{children}</DrawerFooter>;
  return <DialogFooter>{children}</DialogFooter>;
}

/** 关闭所在弹窗的取消按钮 */
export function ResponsiveDialogCancel() {
  const isMobile = useIsMobile();
  const Close = isMobile ? DrawerClose : DialogClose;
  return <Close render={<Button type="button" variant="outline" />}>{m.cancel()}</Close>;
}
