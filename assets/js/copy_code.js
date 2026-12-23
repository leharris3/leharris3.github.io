// Give a BibTeX block in a post the same copy button as on the publications page.
document.querySelectorAll("div.language-bibtex").forEach((block) => {
  block.classList.add("bibtex");
  block.insertAdjacentHTML(
    "afterbegin",
    '<button type="button" class="copy-bibtex" aria-label="Copy BibTeX citation" title="Copy BibTeX citation"><i class="fa-regular fa-copy" aria-hidden="true"></i></button>'
  );
  block.insertAdjacentHTML("beforeend", '<div class="sr-only" role="status"></div>');
});

// Copy only the filtered BibTeX, without syntax markup or button text.
document.querySelectorAll(".copy-bibtex").forEach((button) => {
  const panel = button.closest(".bibtex");
  const code = panel.querySelector("code");
  const status = panel.querySelector('[role="status"]');
  const icon = button.querySelector("i");
  let reset;

  button.addEventListener("click", async () => {
    clearTimeout(reset);
    try {
      await navigator.clipboard.writeText(code.textContent.trim());
      icon.className = "fa-solid fa-check";
      status.classList.add("sr-only");
      status.textContent = "BibTeX citation copied.";
    } catch (error) {
      // Make manual copying easy when clipboard access is unavailable.
      window.getSelection().selectAllChildren(code);
      icon.className = "fa-regular fa-copy";
      status.classList.remove("sr-only");
      status.textContent = "Citation selected. Use your device’s Copy command.";
    }

    reset = setTimeout(() => {
      icon.className = "fa-regular fa-copy";
      status.textContent = "";
    }, 3000);
  });
});

// create element for copy button in code blocks
var codeBlocks = document.querySelectorAll("pre");
codeBlocks.forEach(function (codeBlock) {
  if (codeBlock.closest(".bibtex")) return;
  if (
    (codeBlock.querySelector("pre:not(.lineno)") || codeBlock.querySelector("code")) &&
    codeBlock.querySelector("code:not(.language-chartjs)") &&
    codeBlock.querySelector("code:not(.language-diff2html)") &&
    codeBlock.querySelector("code:not(.language-echarts)") &&
    codeBlock.querySelector("code:not(.language-geojson)") &&
    codeBlock.querySelector("code:not(.language-mermaid)") &&
    codeBlock.querySelector("code:not(.language-vega_lite)")
  ) {
    // create copy button
    var copyButton = document.createElement("button");
    copyButton.className = "copy";
    copyButton.type = "button";
    copyButton.ariaLabel = "Copy code to clipboard";
    copyButton.innerText = "Copy";
    copyButton.innerHTML = '<i class="fa-solid fa-clipboard"></i>';

    // get code from code block and copy to clipboard
    copyButton.addEventListener("click", function () {
      // check if code block has line numbers
      // i.e. `kramdown.syntax_highlighter_opts.block.line_numbers` set to true in _config.yml
      // or using `jekyll highlight` liquid tag with `linenos` option
      if (codeBlock.querySelector("pre:not(.lineno)")) {
        // get code from code block ignoring line numbers
        var code = codeBlock.querySelector("pre:not(.lineno)").innerText.trim();
      } else {
        // if (codeBlock.querySelector('code')) {
        // get code from code block when line numbers are not displayed
        var code = codeBlock.querySelector("code").innerText.trim();
      }
      window.navigator.clipboard.writeText(code);
      copyButton.innerText = "Copied";
      copyButton.innerHTML = '<i class="fa-solid fa-clipboard-check"></i>';
      var waitFor = 3000;

      setTimeout(function () {
        copyButton.innerText = "Copy";
        copyButton.innerHTML = '<i class="fa-solid fa-clipboard"></i>';
      }, waitFor);
    });

    // create wrapper div
    var wrapper = document.createElement("div");
    wrapper.className = "code-display-wrapper";

    // add copy button and code block to wrapper div
    const parent = codeBlock.parentElement;
    parent.insertBefore(wrapper, codeBlock);
    wrapper.append(codeBlock);
    wrapper.append(copyButton);
  }
});
