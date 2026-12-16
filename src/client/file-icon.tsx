import { fileIconPaths } from './file-icon-paths';

// Match the Cheso Design file icons for formats supported by the translator.
const iconFormats: [keyof typeof fileIconPaths, string][] = [
  ['png', 'png jpg jpeg gif bmp webp ico tiff tif heic image svg'],
  ['web', 'html htm'],
  ['md', 'md markdown'],
  ['pdf', 'pdf'],
];

const iconsByFormat = new Map(
  iconFormats.flatMap(([icon, formats]) => formats.split(' ').map(format => [format, icon] as const)),
);

export function FileIcon({ format }: { format: string }) {
  const icon = iconsByFormat.get(format.trim().toLowerCase()) ?? 'file';
  return <svg width={32} height={32} viewBox="0 0 1024 1024" style={{ flex: 'none' }} aria-hidden="true">
    {fileIconPaths[icon].map((path, index) => <path key={index} {...path} />)}
  </svg>;
}
