'use strict';
/**
 * Puts the app icon and name into the packaged "Wix Order Console.exe".
 * electron-builder does this with rcedit, which only runs on Windows (or with Wine).
 * When building on Linux/macOS this hook does the same job in pure JavaScript.
 * On Windows (for example GitHub Actions) it does nothing, because rcedit already handled it.
 */
const fs = require('fs');
const path = require('path');

exports.default = async function afterPack(context) {
  if (process.platform === 'win32') return;
  const ResEdit = require('resedit');

  const name = context.packager.appInfo.productFilename;
  const version = context.packager.appInfo.version;
  const exePath = path.join(context.appOutDir, `${name}.exe`);
  const iconPath = path.join(context.packager.projectDir, 'build', 'icon.ico');

  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  // icon
  const icons = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath)).icons.map((i) => i.data);
  const group = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries)[0];
  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(res.entries, group ? group.id : 1, group ? group.lang : 1033, icons);

  // name shown in Task Manager and file properties
  const info = ResEdit.Resource.VersionInfo.fromEntries(res.entries)[0];
  if (info) {
    const lang = info.getAllLanguagesForStringValues()[0] || { lang: 1033, codepage: 1200 };
    info.setStringValues(lang, {
      FileDescription: name, ProductName: name, InternalName: name, OriginalFilename: `${name}.exe`,
      FileVersion: version, ProductVersion: version, CompanyName: '', LegalCopyright: '',
    });
    info.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));
  console.log(`  • icon and name embedded in ${name}.exe (afterPack)`);
};
