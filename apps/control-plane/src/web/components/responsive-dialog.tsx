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
import { cn } from "@/lib/utils";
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
      <Drawer open={open} showSwipeHandle onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{title}</DrawerTitle>
            {description && <DrawerDescription>{description}</DrawerDescription>}
          </DrawerHeader>
          <div
            className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto px-4 pt-4", !footer && "pb-4")}
          >
            {children}
          </div>
          {footer && <DrawerFooter className="flex-row justify-end border-t pt-3">{footer}</DrawerFooter>}
        </DrawerContent>
      </Drawer>
    );
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <DialogContent className="flex max-h-[90svh] flex-col sm:max-w-lg">
        <DialogHeader className="shrink-0">
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">{children}</div>
        {footer && <DialogFooter className="shrink-0">{footer}</DialogFooter>}
      </DialogContent>
    </Dialog>
  );
}

/** 弹窗内可滚动的表单主体区域，确保标题与底部操作栏始终可见；px-3/pb-2 为 Switch 扩大触控区（-inset-x-3/-inset-y-2）留出空间避免出现假滚动条 */
export function ResponsiveDialogBody({
  children,
  className,
  ref,
}: {
  children: ReactNode;
  className?: string;
  ref?: React.Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={ref}
      className={cn(
        "-mx-3 flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto px-3 pt-0.5 pb-2 sm:max-h-[70svh]",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** 放在表单末尾的弹窗底栏，让提交按钮留在 <form> 内；按钮靠右排列 */
export function ResponsiveDialogFooter({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();
  if (isMobile) {
    return (
      <DrawerFooter className="sticky bottom-0 -mx-4 -mb-4 flex-row justify-end border-t bg-popover/95 pt-3 backdrop-blur-xs">
        {children}
      </DrawerFooter>
    );
  }
  return <DialogFooter className="shrink-0">{children}</DialogFooter>;
}

/** 关闭所在弹窗的取消按钮 */
export function ResponsiveDialogCancel() {
  const isMobile = useIsMobile();
  const Close = isMobile ? DrawerClose : DialogClose;
  return <Close render={<Button type="button" variant="outline" />}>{m.cancel()}</Close>;
}
