import type { SVGProps } from "react";

export function IceWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M83 26H168.37L194 51.63 62 87V47Z"
        className="fill-ice-mark-accent dark:fill-ice-mark-accent-dark"
      />
      <path
        d="M62 115 194 79.63V194L158 230H86L62 206Z"
        className="fill-ice-mark-body dark:fill-ice-mark-body-dark"
      />
    </svg>
  );
}
