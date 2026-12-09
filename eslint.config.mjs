import pkg from '@n8n/node-cli/eslint';

export default pkg.nodeLintConfig ?? pkg.default ?? pkg;
