/**
 * Inline SVG icons for the notification cards, exported from the Figma frames
 * (`Mac App + Watch`). Inlined as components (rather than <img> asset URLs) to
 * match the codebase's lucide-style icon convention and to size cleanly —
 * notably the TwinMind mark, whose exported file carries a large drop-shadow
 * bounding box that would shrink the glyph if rendered as a raw image.
 */

/** Google Meet logo (Figma node 161:35), 32×32 artwork. Used on the calendar
 *  "Join Meeting" pill for every platform per product decision. */
export function GoogleMeetIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path fillRule="evenodd" clipRule="evenodd" d="M8.49971 20.99V10.99C8.49971 10.99 3.02471 9.96499 2.14971 10.84C2.05471 10.935 1.99971 11.065 1.99971 11.2V21.46C1.99971 22.885 8.49971 20.99 8.49971 20.99Z" fill="#1D83F2" />
      <path fillRule="evenodd" clipRule="evenodd" d="M17.9994 16.0094V20.9894H8.41937L8.20937 27.5094H22.2544C23.4944 27.5094 24.5044 26.5044 24.5044 25.2594V16.0094H18.0044H17.9994Z" fill="#0BA84A" />
      <path fillRule="evenodd" clipRule="evenodd" d="M1.99971 25.2599C1.99971 26.5049 3.00471 27.5099 4.24971 27.5099H8.49971V20.9899H1.99971V25.2599Z" fill="#0267CC" />
      <path fillRule="evenodd" clipRule="evenodd" d="M8.43476 10.9901H17.9998V16.0101L24.4998 16.0001V6.75005C24.4998 6.15005 24.2598 5.58005 23.8398 5.15505C23.4148 4.73005 22.8398 4.49505 22.2448 4.50005C18.2298 4.51505 10.1298 4.49505 8.71476 4.49005C8.57976 4.49005 8.44976 4.54505 8.34976 4.64005C7.47476 5.52005 8.43976 10.9901 8.43976 10.9901H8.43476Z" fill="#F9B406" />
      <path fillRule="evenodd" clipRule="evenodd" d="M28.4 24.8002C25.135 22.0352 18 16.0102 18 16.0102C18 16.0102 25.13 9.98018 28.4 7.22018C28.69 6.97518 29.095 6.92018 29.44 7.08518C29.785 7.24518 30.005 7.59518 30.005 7.98018V24.0452C30.005 24.4302 29.785 24.7752 29.44 24.9402C29.095 25.1052 28.69 25.0502 28.4 24.8052V24.8002Z" fill="#0BA84A" />
      <path fillRule="evenodd" clipRule="evenodd" d="M24.5 10.515V21.505L18 16.01L24.5 10.515Z" fill="#097A2B" />
      <path fillRule="evenodd" clipRule="evenodd" d="M8.50031 10.9902V4.53516C8.44531 4.56016 8.39531 4.59516 8.35031 4.64016C7.47531 5.52016 3.02531 9.96516 2.15031 10.8402C2.10531 10.8852 2.07031 10.9352 2.04531 10.9902H8.50031Z" fill="#EF3930" />
    </svg>
  );
}

/** TwinMind brand mark (Figma node 180:91): a gradient circle with the orange
 *  glyph. Cropped to the 24×24 artwork (the export's filter inflated the canvas
 *  to 88×88). Used on the meeting-detection "Capture Notes" pill. */
export function TwinMindMarkIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="28 28 24 24" className={className} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <g clipPath="url(#tm_clip)">
        <rect x="28" y="28" width="24" height="24" rx="12" fill="url(#tm_grad)" />
        <path d="M37.3566 43.2186C37.5027 41.89 38.6598 40.8821 40.039 40.8821C41.4098 40.8821 42.5629 41.8781 42.7191 43.1975L43.7172 53.6968H36.4706L37.3566 43.2186Z" fill="#FF7400" />
        <path d="M40.1181 39.3931C41.7982 39.3931 43.1603 38.1068 43.1603 36.52C43.1603 34.9333 41.7982 33.647 40.1181 33.647C38.4381 33.647 37.0762 34.9333 37.0762 36.52C37.0762 38.1068 38.4381 39.3931 40.1181 39.3931Z" fill="#FF7400" />
      </g>
      <defs>
        <linearGradient id="tm_grad" x1="45.6611" y1="55.75" x2="35.5782" y2="28" gradientUnits="userSpaceOnUse">
          <stop stopColor="#00355B" />
          <stop offset="1" stopColor="#0077AF" />
        </linearGradient>
        <clipPath id="tm_clip">
          <rect x="28" y="28" width="24" height="24" rx="12" fill="white" />
        </clipPath>
      </defs>
    </svg>
  );
}

/** Circular dismiss "X" (Figma node 161:46), 20×20. Revealed on card hover. */
export function DismissXIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={className} fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <rect x="0.375" y="0.375" width="19.25" height="19.25" rx="9.625" fill="white" />
      <rect x="0.375" y="0.375" width="19.25" height="19.25" rx="9.625" stroke="#39789D" strokeWidth="0.75" />
      <path d="M7.5 7.5L10 10M10 10L12.5 12.5M10 10L12.5 7.5M10 10L7.5 12.5" stroke="#39779C" strokeWidth="1.125" strokeLinecap="round" />
    </svg>
  );
}
