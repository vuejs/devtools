# Features

Explore the features of Vue DevTools.

## Overview

Shows a quick overview of your app, including the Vue version, pages and components.

![overview](/features/overview.png)

## Pages

The Pages tab lists your routes and lets you navigate between pages. Enter a path in the text box to see which routes it matches.

![pages](/features/pages.png)

## Components

The Components tab shows the component tree and state. You can edit state values and scroll to a component on the page.

![components](/features/components.png)

## Timeline

The Timeline tab shows how long components take to render and update, along with component, mouse and keyboard events. Vue DevTools records these built-in events while at least one connected panel has Timeline open, even if the panel is collapsed.

![timeline](/features/timeline.png)

## Router

The Router tab integrates with [Vue Router](https://github.com/vuejs/router) to show your routes and their details.

![router](/features/router.png)

## Pinia

The Pinia tab integrates with [Pinia](https://github.com/vuejs/pinia) to show your stores and let you edit their state.

![pinia](/features/pinia.png)

## Graph

The Graph tab shows the reactive dependencies of the selected component.

## Settings

Use the Settings tab to customize Vue DevTools.

![settings](/features/settings.png)

## Inspect (Vite only)

Inspect uses Vite DevTools to show how Vite transforms your modules.

## Inspector (Vite only)

Vue DevTools v9 includes component inspection in its Vite DevTools dock. Activate the component
locator, select an element in the page, and Vue DevTools will reveal its owning Vue component.

![inspector](/features/inspector.png)

## Command Palette

Use the Command Palette to navigate panels, run commands, and open the Vue documentation. Press `Ctrl+K` or `Cmd+K` to open it.

![command-palette](/features/command-palette.png)

## Multiple App Support

If your app uses multiple Vue instances, you can switch between them in the top left corner of the DevTools.

![multiple-apps](/features/multi-app.png)
