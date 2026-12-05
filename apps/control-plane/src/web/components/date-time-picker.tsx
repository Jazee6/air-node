import { CalendarIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { zhCN } from "react-day-picker/locale/zh-CN";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { getLocale } from "@/paraglide/runtime.js";
import { m } from "@/paraglide/messages.js";

const DEFAULT_TIME = "23:59";
const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 选择本地日期与时间；值为 datetime-local 格式（YYYY-MM-DDTHH:mm），空字符串表示未设置 */
export function DateTimePicker({
  id,
  value,
  onChange,
  placeholder,
}: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false);
  const [datePart, timePart = DEFAULT_TIME] = value ? value.split("T") : [];
  const date = datePart ? new Date(`${datePart}T00:00`) : undefined;
  const locale = getLocale();

  return (
    <div className="flex gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={<Button id={id} variant="outline" className="min-w-0 flex-1 justify-start font-normal" />}
        >
          <CalendarIcon />
          {date ? (
            new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date)
          ) : (
            <span className="text-muted-foreground">{placeholder}</span>
          )}
        </PopoverTrigger>
        <PopoverContent className="w-auto p-0" align="start">
          <Calendar
            mode="single"
            selected={date}
            defaultMonth={date}
            locale={locale === "zh" ? zhCN : undefined}
            onSelect={(next) => {
              if (!next) return;
              onChange(`${ymd(next)}T${timePart}`);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      <Input
        type="time"
        className="w-28"
        aria-label={placeholder}
        disabled={!date}
        value={date ? timePart : ""}
        onChange={(e) => datePart && e.target.value && onChange(`${datePart}T${e.target.value}`)}
      />
      {value && (
        <Button type="button" variant="ghost" size="icon" aria-label={m.clear()} onClick={() => onChange("")}>
          <XIcon />
        </Button>
      )}
    </div>
  );
}
