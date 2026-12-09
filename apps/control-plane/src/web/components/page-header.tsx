import { type ReactNode, createContext, useContext } from "react";
import { createPortal } from "react-dom";

/** 吸顶 header 左侧的插槽，由管理界面布局提供 */
export const PageHeaderSlot = createContext<HTMLElement | null>(null);

/** 把内容渲染到吸顶 header 左侧 */
export function PageHeader({ children }: { children: ReactNode }) {
  const slot = useContext(PageHeaderSlot);
  return slot ? createPortal(children, slot) : null;
}

export function PageTitle({ children }: { children: ReactNode }) {
  return (
    <PageHeader>
      <h1 className="truncate font-heading text-base font-semibold tracking-tight">{children}</h1>
    </PageHeader>
  );
}
