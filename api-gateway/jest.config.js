/** Jest configuration for API Gateway unit and integration tests. */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.js'],
  moduleFileExtensions: ['js', 'json'],
  clearMocks: true,
  verbose: false,
  collectCoverageFrom: [
    'services/phonepe/**/*.js',
    'routes/phonepe.js',
    '!services/phonepe/__tests__/**'
  ],
  coverageDirectory: 'coverage'
};
