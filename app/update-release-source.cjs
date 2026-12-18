// first-run downloads come from this repo's releases
const REPOSITORY = "izzy586/open-aim";

function releaseSource() {
  const page = `https://github.com/${REPOSITORY}/releases`;
  return { page, assets: `${page}/download/` };
}

module.exports = { releaseSource, REPOSITORY };
