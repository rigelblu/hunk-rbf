/** What stands before a selected revision and a selected file. */
export const SELECTED_SIGN = "✓";

/**
 * Draw the label before a revision: the sign that it's selected in its own color, and words such as
 * `From` or an extension's tag in theirs. The layout fits the text, this only colors it.
 */
export function RowLabel({
  text,
  color,
  signColor,
}: {
  text: string;
  color: string;
  signColor: string;
}) {
  const isSelected = text.startsWith(SELECTED_SIGN);
  return (
    <text fg={color}>
      <b>
        {isSelected ? <span fg={signColor}>{SELECTED_SIGN}</span> : null}
        {isSelected ? text.slice(SELECTED_SIGN.length) : text}
      </b>
    </text>
  );
}
