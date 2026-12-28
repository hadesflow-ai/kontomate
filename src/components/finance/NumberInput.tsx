import { forwardRef, useState, type ChangeEvent, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { MASK, valuesHidden } from "@/lib/format";
import { tidyNumber, type NumberKind } from "@/lib/validate";
import { t } from "@/i18n";

type Props = Omit<ComponentProps<"input">, "type" | "inputMode" | "value"> & { value: string; kind?: NumberKind; signed?: boolean; isPublic?: boolean };
const NOTHING = { text: "", over: "" };

/**
 * A field for a typed number. It keeps the text as typed; on leaving it, it shows the number as it was understood
 * ("1,234" → "1,234.00"), so a misreading is seen before it is saved. `kind` as in parseNum; `signed` when the
 * number may be negative (the number keys of a phone have no minus). Fill it with numText(), never with String().
 *
 * While amounts are hidden, a number that wasn't typed here is masked: the field looks empty, and leaving it empty
 * keeps the number (the page's value doesn't change). `isPublic`: not a personal number, such as a market price.
 */
export const NumberInput = forwardRef<HTMLInputElement, Props>(
  ({ kind = "money", signed, isPublic, value, placeholder, title, onChange, onBlur, ...props }, ref) => {
    /** What was typed here while amounts are hidden, and the number it was typed over. */
    const [typed, setTyped] = useState(NOTHING);
    const hidden = valuesHidden() && !isPublic;
    const masked = hidden && value !== "" && value !== typed.text;
    const change = (e: ChangeEvent<HTMLInputElement>) => {
      const text = e.target.value, over = masked ? value : value === typed.text ? typed.over : ""; // the page may have changed the number itself
      setTyped(hidden && text ? { text, over } : NOTHING);
      onChange?.(hidden && !text && over ? { ...e, target: { ...e.target, value: over } } : e);
    };
    return (
      <Input {...props} ref={ref} value={masked ? "" : value} placeholder={masked ? MASK : placeholder} title={masked ? t("accounts.amountHidden") : title}
        inputMode={signed ? "text" : "decimal"} autoComplete="off" onChange={change}
        onBlur={(e) => {
          const field = e.currentTarget, text = tidyNumber(field.value, kind);
          if (text !== field.value) {
            field.value = text;
            change(e as unknown as ChangeEvent<HTMLInputElement>); // the page's state takes the tidy text over
          }
          onBlur?.(e);
        }} />
    );
  },
);
NumberInput.displayName = "NumberInput";
