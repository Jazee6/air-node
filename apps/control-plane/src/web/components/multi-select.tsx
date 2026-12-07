import { Fragment } from "react";
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxValue,
  useComboboxAnchor,
} from "@/components/ui/combobox";

export type Option = { value: string; label: string };

/** 多选：已选项显示为 Chip，可输入筛选 */
export function MultiSelect({
  id,
  options,
  value,
  onChange,
  empty,
  placeholder,
  invalid,
}: {
  id?: string;
  options: Option[];
  value: string[];
  onChange: (value: string[]) => void;
  empty: string;
  placeholder?: string;
  invalid?: boolean;
}) {
  const anchor = useComboboxAnchor();
  const labels = new Map(options.map((o) => [o.value, o.label]));
  return (
    <Combobox
      multiple
      autoHighlight
      items={options.map((o) => o.value)}
      itemToStringLabel={(v: string) => labels.get(v) ?? v}
      value={value}
      onValueChange={(next: string[]) => onChange(next)}
    >
      <ComboboxChips ref={anchor} className="w-full">
        <ComboboxValue>
          {(selected: string[]) => (
            <Fragment>
              {selected.map((v) => (
                <ComboboxChip key={v}>{labels.get(v) ?? v}</ComboboxChip>
              ))}
              <ComboboxChipsInput
                id={id}
                placeholder={selected.length === 0 ? placeholder : undefined}
                aria-invalid={invalid}
              />
            </Fragment>
          )}
        </ComboboxValue>
      </ComboboxChips>
      <ComboboxContent anchor={anchor}>
        <ComboboxEmpty>{empty}</ComboboxEmpty>
        <ComboboxList>
          {(v: string) => (
            <ComboboxItem key={v} value={v}>
              {labels.get(v) ?? v}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxContent>
    </Combobox>
  );
}
