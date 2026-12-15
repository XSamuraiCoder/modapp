project = 'modapp'
author = 'XSamuraiCoder'
copyright = '2026, XSamuraiCoder'
release = version = '3.9.2'
html_theme = 'sphinx_rtd_theme'
extensions = ['sphinx_rtd_theme']
html_show_sourcelink = True
html_context = {'display_github': False}
html_theme_options = {'collapse_navigation': False, 'navigation_depth': 3}
highlight_language = 'javascript'
suppress_warnings = ['misc.highlighting_failure']
html_static_path = ['_static']
templates_path = ['_templates']
html_css_files = ['https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;700&family=Inter:wght@400;500;600&family=Material+Symbols+Outlined&display=swap', 'modapp.css', 'wrap.css']
html_favicon = '_static/icon.svg'
