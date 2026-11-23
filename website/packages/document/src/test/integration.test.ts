import { describe, it, expect } from 'vitest';
import { 
  createEmptyDocument, 
  createAndValidateDocument, 
  createWithTokens
} from '../index';

describe('Document Integration Tests', () => {
  it('should successfully create and validate a document with custom tokens', () => {
    const customTokens = {
      colors: {
        primary: '#ff0000',
        secondary: '#00ff00',
        background: '#0000ff',
        surface: '#ffffff',
      },
      spacing: {
        xs: 2,
        sm: 4,
        md: 6,
        lg: 8,
        xl: 10,
      },
      typography: {
        fontFamily: {
          sans: 'Arial',
          serif: 'Times New Roman',
          mono: 'Courier New',
        },
        fontSize: {
          xs: 10,
          sm: 12,
          md: 14,
          lg: 16,
          xl: 18,
        },
        fontWeight: {
          regular: 400,
          medium: 500,
          bold: 700,
        },
        lineHeight: {
          tight: 1.1,
          normal: 1.3,
          relaxed: 1.5,
        },
      },
    };

    const doc = createWithTokens(customTokens);
    const isValid = createAndValidateDocument(doc);
    
    expect(isValid).not.toBeNull();
    expect(isValid?.tokens.colors.primary).toBe('#ff0000');
    expect(isValid?.tokens.spacing.xs).toBe(2);
  });

  it('should successfully create and validate a document with pages and nodes', () => {
    const doc = createEmptyDocument();
    
    doc.pages['home'] = {
      id: 'home',
      route: '/home',
      title: 'Home Page',
      description: 'Welcome to our home page',
    };
    
    doc.nodes['node1'] = {
      id: 'node1',
      type: 'heading',
      parentId: 'home',
      order: 1,
      properties: {
        text: 'Hello World',
      },
    };

    const isValid = createAndValidateDocument(doc);
    
    expect(isValid).not.toBeNull();
    expect(isValid?.pages['home']).toBeDefined();
    expect(isValid?.nodes['node1']).toBeDefined();
    expect(isValid?.nodes['node1'].type).toBe('heading');
  });

  it('should successfully create and validate a document with scenes and assets', () => {
    const doc = createEmptyDocument();
    
    doc.scenes['scene1'] = {
      id: 'scene1',
      modelUrl: 'https://example.com/model.glb',
      camera: {
        type: 'perspective',
        fov: 60,
        position: [0, 0, 0],
        target: [0, 0, -10],
        up: [0, 1, 0],
      },
    };
    
    doc.assets['asset1'] = {
      id: 'asset1',
      type: 'image',
      url: 'https://example.com/image.png',
      mimeType: 'image/png',
    };

    const isValid = createAndValidateDocument(doc);
    
    expect(isValid).not.toBeNull();
    expect(isValid?.scenes['scene1']).toBeDefined();
    expect(isValid?.assets['asset1']).toBeDefined();
    expect(isValid?.scenes['scene1'].modelUrl).toBe('https://example.com/model.glb');
  });

  it('should successfully create and validate a complex document with all components', () => {
    const doc = createEmptyDocument();
    
    doc.tokens.colors.primary = '#ff0000';
    
    doc.pages['home'] = {
      id: 'home',
      route: '/home',
      title: 'Home Page',
    };
    
    doc.nodes['node1'] = {
      id: 'node1',
      type: 'text',
      parentId: 'home',
      order: 1,
      properties: {
        content: 'Some content',
      },
    };
    
    doc.animations['anim1'] = {
      id: 'anim1',
      type: 'fade',
      keyframes: [
        { time: 0, properties: { opacity: 0 } },
        { time: 1, properties: { opacity: 1 } },
      ],
    };
    
    doc.scenes['scene1'] = {
      id: 'scene1',
      modelUrl: 'https://example.com/model.glb',
      camera: {
        type: 'perspective',
        fov: 60,
      },
    };
    
    doc.assets['asset1'] = {
      id: 'asset1',
      type: 'model',
      url: 'https://example.com/model.glb',
    };

    const isValid = createAndValidateDocument(doc);
    
    expect(isValid).not.toBeNull();
    expect(isValid?.pages['home']).toBeDefined();
    expect(isValid?.nodes['node1']).toBeDefined();
    expect(isValid?.animations['anim1']).toBeDefined();
    expect(isValid?.scenes['scene1']).toBeDefined();
    expect(isValid?.assets['asset1']).toBeDefined();
  });

  it('should return null for invalid document data', () => {
    const invalidData = {
      tokens: {
        colors: {
          primary: 'not-a-color',
          secondary: '#00ff00',
          background: '#0000ff',
          surface: '#ffffff',
        },
        spacing: {
          xs: -1,
          sm: 4,
          md: 6,
          lg: 8,
          xl: 10,
        },
        typography: {
          fontFamily: {
            sans: 'Arial',
          },
          fontSize: {
            md: 14,
          },
        },
      },
    };

    const isValid = createAndValidateDocument(invalidData);
    expect(isValid).toBeNull();
  });
});
