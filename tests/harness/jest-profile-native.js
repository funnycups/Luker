process.env.LUKER_TEST_PROFILE = 'native';
// Native parity suites test the compiled C++20 addon against local filesystem
// and JS/WASM reference engines; external SQL databases are not leased here.
process.env.LUKER_DISABLE_MYSQL_TESTS = '1';
process.env.LUKER_DISABLE_POSTGRES_TESTS = '1';
