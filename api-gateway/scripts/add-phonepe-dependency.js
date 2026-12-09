const fs = require('fs')
const packageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8'))
if (!packageJson.dependencies['@phonepe-pg/pg-sdk-node']) {
  packageJson.dependencies['@phonepe-pg/pg-sdk-node'] = '^2.0.6'
  fs.writeFileSync('./package.json', JSON.stringify(packageJson, null, 2) + '\n')
}
