import { forwardRef, type ChangeEvent, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";
import { tidyNumber, type NumberKind } from "@/lib/validate";

/**
 * A field for a typed number. It keeps the text as typed; on leaving it, it shows the number as it was understood
 * ("1,234" → "1,234.00"), so a misreading is seen before it is saved. `kind` as in parseNum; `signed` when the
 * number may be negative (the number keys of a phone have no minus). Fill it with numText(), never with String().
 */
export const NumberInput = forwardRef<HTMLInputElement, Omit<ComponentProps<"input">, "type" | "inputMode"> & { kind?: NumberKind; signed?: boolean }>(
  ({ kind = "money", signed, onChange, onBlur, ...props }, ref) => (
    <Input {...props} ref={ref} inputMode={signed ? "text" : "decimal"} autoComplete="off" onChange={onChange}
      onBlur={(e) => {
        const field = e.currentTarget, text = tidyNumber(field.value, kind);
        if (text !== field.value) {
          field.value = text;
          onChange?.(e as unknown as ChangeEvent<HTMLInputElement>); // the page's state takes the tidy text over
        }
        onBlur?.(e);
      }} />
  ),
);
NumberInput.displayName = "NumberInput";
