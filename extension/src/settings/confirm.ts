interface ConfirmOptions {
  title: string;
  description: string;
  confirmLabel: string;
}

export function confirmSettingsAction(options: ConfirmOptions): Promise<boolean> {
  const dialog = document.createElement("dialog");
  dialog.className = "confirm-dialog";
  dialog.setAttribute("aria-labelledby", "confirm-settings-title");
  dialog.setAttribute("aria-describedby", "confirm-settings-description");
  const head = document.createElement("header");
  head.className = "connection-dialog-head";
  const title = document.createElement("h2");
  title.id = "confirm-settings-title";
  title.textContent = options.title;
  head.append(title);
  const body = document.createElement("div");
  body.className = "detail confirm-detail";
  const description = document.createElement("p");
  description.id = "confirm-settings-description";
  description.className = "confirm-description";
  description.textContent = options.description;
  const actions = document.createElement("div");
  actions.className = "d-actions confirm-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "btn";
  cancel.textContent = "取消";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "btn btn-danger";
  confirm.textContent = options.confirmLabel;
  actions.append(cancel, confirm);
  body.append(description, actions);
  dialog.append(head, body);
  document.body.append(dialog);

  return new Promise((resolve) => {
    const done = (confirmed: boolean) => {
      if (dialog.open) dialog.close(confirmed ? "confirm" : "cancel");
    };
    cancel.addEventListener("click", () => done(false));
    confirm.addEventListener("click", () => done(true));
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      done(false);
    });
    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.remove();
      resolve(confirmed);
    }, { once: true });
    dialog.showModal();
    cancel.focus();
  });
}
